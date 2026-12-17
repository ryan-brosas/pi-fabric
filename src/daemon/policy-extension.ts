import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  defineDoc,
  defineExtension,
  defineSignal,
  GenerationTask,
  hook,
  section,
  ToolTask,
  type Extension,
  type JsonObject,
  type SignalToken,
} from "@earendil-works/pi-durable";
import { writePolicyDenial, type FabricWritePolicy } from "../agents/write-guard.js";
import type { FabricAgentLineage } from "../agents/child-env.js";
import type { FabricScope } from "../protocol.js";
import { formatDaemonObservationsSection } from "./observations-section.js";
import { stepDaemonApproval } from "../verified/daemon.js";
import type { DaemonBashSandboxMode, DaemonConversationKind, DaemonPendingApproval } from "./protocol.js";
import type { DaemonWorkspaceCache } from "./repo-index.js";

const APPROVAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MUTATING_TOOLS = new Set(["write", "edit", "bash", "powershell", "fabric_exec"]);
const CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"];
const CONTEXT_CACHE_TTL_MS = 5_000;
const MAX_POLICY_CACHE_ENTRIES = 128;

interface CachedContextFiles {
  cachedAt: number;
  files: Array<{ path: string; content: string; mtimeMs: number; size: number }>;
}

interface CachedSkillCatalog {
  stats: Array<{ path: string; exists: boolean; mtimeMs: number; size: number }>;
  xml: string | undefined;
}

const projectContextCache = new Map<string, CachedContextFiles>();
const childSkillsCache = new Map<string, CachedSkillCatalog>();

const touchBounded = <K, V>(cache: Map<K, V>, key: K, value: V, limit = MAX_POLICY_CACHE_ENTRIES): void => {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

export interface DaemonConversationMeta {
  externalId: string;
  kind: DaemonConversationKind;
  name: string;
  cwd: string;
  projectRoot?: string;
  meshRoot?: string;
  parentId?: string;
  rootId?: string;
  fullCodeMode: boolean;
  recursive: boolean;
  modelMatch?: "exact" | "fallback";
  pinnedModel?: string;
  writePolicy?: FabricWritePolicy;
  approvalMode: "allow" | "ask";
  /** Whether bridged third-party Pi ExtensionAPI extensions are enabled for this conversation (default true). */
  piExtensionsEnabled?: boolean;
  /** Whether repo AGENTS.md/CLAUDE.md project context files are injected (default true). */
  projectContext?: boolean;
  scope?: Readonly<FabricScope>;
  lineage?: FabricAgentLineage;
  childSkills?: { catalog: string[]; noSkills?: boolean };
  hashline?: boolean;
  bashSandbox?: DaemonBashSandboxMode;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  schema?: Record<string, unknown>;
  createdAt: number;
  completedAt?: number;
  deletedAt?: number;
}

/** Per-conversation policy, identity, and prompt metadata stored durably in the Harness. */
export const FabricMetaDoc = defineDoc<JsonObject>({
  kind: "fabric.daemon.meta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    externalId: "",
    kind: "session",
    name: "session",
    cwd: "",
    fullCodeMode: true,
    recursive: false,
    approvalMode: "allow",
    createdAt: 0,
  }),
  checkpointWhen: () => true,
});

/** Narrow a raw FabricMetaDoc JsonObject snapshot to DaemonConversationMeta. */
export function readFabricMeta(raw: Readonly<JsonObject> | undefined): DaemonConversationMeta | undefined {
  if (!raw || typeof raw.externalId !== "string") return undefined;
  return raw as unknown as DaemonConversationMeta;
}

/** Serialize DaemonConversationMeta into a clean JsonObject without undefined properties. */
export function toFabricMetaJson(meta: DaemonConversationMeta): JsonObject {
  return JSON.parse(JSON.stringify(meta)) as JsonObject;
}

export interface DaemonApprovalValue {
  allow: boolean;
  reason?: string;
}

/** Signal delivered when an attached client or parent answers a parked tool approval gate. */
export const DaemonApprovalSignal: SignalToken<DaemonApprovalValue> = defineSignal({
  name: "fabric.daemon.approval",
  version: 1,
  schema: {
    type: "object",
    properties: {
      allow: { type: "boolean" },
      reason: { type: "string" },
    },
    required: ["allow"],
  },
}) as unknown as SignalToken<DaemonApprovalValue>;

/** Load AGENTS.md / CLAUDE.md files walking up from cwd to projectRoot/filesystem root. */
function loadProjectContextFiles(cwd: string, stopAt?: string): Array<{ path: string; content: string }> {
  if (!cwd) return [];
  const cacheKey = `${path.resolve(cwd)}\0${stopAt ? path.resolve(stopAt) : ""}`;
  const now = Date.now();
  const cached = projectContextCache.get(cacheKey);
  if (cached && now - cached.cachedAt <= CONTEXT_CACHE_TTL_MS) {
    let valid = true;
    for (const file of cached.files) {
      try {
        const st = fs.statSync(file.path);
        if (!st.isFile() || st.mtimeMs !== file.mtimeMs || st.size !== file.size) {
          valid = false;
          break;
        }
      } catch {
        valid = false;
        break;
      }
    }
    if (valid) {
      touchBounded(projectContextCache, cacheKey, cached);
      return cached.files.map(({ path: filePath, content }) => ({ path: filePath, content }));
    }
  }

  const results: Array<{ path: string; content: string; mtimeMs: number; size: number }> = [];
  const seen = new Set<string>();
  const resolvedStop = stopAt ? path.resolve(stopAt) : undefined;
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 12; depth++) {
    for (const name of CONTEXT_FILE_NAMES) {
      const candidate = path.join(dir, name);
      if (seen.has(candidate)) continue;
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size > 256 * 1024) continue;
        seen.add(candidate);
        results.unshift({
          path: candidate,
          content: fs.readFileSync(candidate, "utf8").trim(),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
        break;
      } catch {
        // Missing or unreadable context file.
      }
    }
    if (resolvedStop && dir === resolvedStop) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  touchBounded(projectContextCache, cacheKey, { cachedAt: now, files: results });
  return results.map(({ path: filePath, content }) => ({ path: filePath, content }));
}

/** Escape XML character data inside generated `<available_skills>` blocks. */
function escapeSkillXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Extract frontmatter `name` and `description` from a SKILL.md file without external YAML deps. */
function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match?.[1]) return {};
  let name: string | undefined;
  let description: string | undefined;
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    let rawValue = kv[2]!.trim();
    if ((rawValue === "|" || rawValue === ">" || rawValue === "|-" || rawValue === ">-") && i + 1 < lines.length) {
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < lines.length && (/^\s+/.test(lines[j]!) || lines[j]!.trim() === "")) {
        blockLines.push(lines[j]!.trim());
        j += 1;
      }
      rawValue = blockLines.filter(Boolean).join(" ").trim();
      i = j - 1;
    } else if (
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
    ) {
      rawValue = rawValue.slice(1, -1);
    }
    if (key === "name" && rawValue) name = rawValue;
    else if (key === "description" && rawValue) description = rawValue;
  }
  return { ...(name ? { name } : {}), ...(description ? { description } : {}) };
}

/** Format explicit child skill catalog into `<available_skills>` section XML. */
function formatChildSkillsSection(catalog: readonly string[]): string | undefined {
  if (catalog.length === 0) return undefined;
  const cacheKey = catalog.join("\0");
  const cached = childSkillsCache.get(cacheKey);
  if (cached) {
    let valid = true;
    for (const stEntry of cached.stats) {
      try {
        const st = fs.statSync(stEntry.path);
        if (!stEntry.exists || st.mtimeMs !== stEntry.mtimeMs || st.size !== stEntry.size) {
          valid = false;
          break;
        }
      } catch {
        if (stEntry.exists) {
          valid = false;
          break;
        }
      }
    }
    if (valid) {
      touchBounded(childSkillsCache, cacheKey, cached);
      return cached.xml;
    }
  }

  const stats: CachedSkillCatalog["stats"] = [];
  const entries: Array<{ name: string; description: string; location: string }> = [];
  for (const filePath of catalog) {
    let source: string;
    try {
      const st = fs.statSync(filePath);
      stats.push({ path: filePath, exists: true, mtimeMs: st.mtimeMs, size: st.size });
      source = fs.readFileSync(filePath, "utf8");
    } catch {
      stats.push({ path: filePath, exists: false, mtimeMs: 0, size: 0 });
      continue;
    }
    const meta = parseSkillFrontmatter(source);
    const name = meta.name || path.basename(path.dirname(filePath)) || path.basename(filePath, ".md");
    entries.push({
      name,
      description: meta.description ?? "",
      location: filePath,
    });
  }
  let xml: string | undefined;
  if (entries.length > 0) {
    const lines = ["<available_skills>"];
    for (const entry of entries) {
      lines.push("  <skill>");
      lines.push(`    <name>${escapeSkillXml(entry.name)}</name>`);
      if (entry.description) lines.push(`    <description>${escapeSkillXml(entry.description)}</description>`);
      lines.push(`    <location>${escapeSkillXml(entry.location)}</location>`);
      lines.push("  </skill>");
    }
    lines.push("</available_skills>");
    xml = lines.join("\n");
  }
  touchBounded(childSkillsCache, cacheKey, { stats, xml });
  return xml;
}

const readFabricMetaCoalesced = <CId>(
  inFlightMetaSnapshots: Map<string, Promise<DaemonConversationMeta | undefined>>,
  readSnapshot: (doc: typeof FabricMetaDoc, conversationId: CId, context: never) => Promise<Readonly<JsonObject> | undefined>,
  conversationId: CId,
  context: never,
): Promise<DaemonConversationMeta | undefined> => {
  const key = String(conversationId);
  const existing = inFlightMetaSnapshots.get(key);
  if (existing) return existing;
  const promise = Promise.resolve(readSnapshot(FabricMetaDoc, conversationId, context))
    .then((raw) => readFabricMeta(raw))
    .finally(() => {
      if (inFlightMetaSnapshots.get(key) === promise) inFlightMetaSnapshots.delete(key);
    });
  inFlightMetaSnapshots.set(key, promise);
  return promise;
};

export interface PolicyExtensionCallbacks {
  onApprovalRequested?: (approval: DaemonPendingApproval) => void;
  workspaceCache?: DaemonWorkspaceCache;
  /** Agent directory holding global observations; enables the `observations` prompt section. */
  agentDir?: string;
}

/**
 * Shared daemon policy extension:
 * - Enforces per-conversation `writePolicy` confinement in `ToolTask.beforeTool`
 * - Supports durable `defineSignal`-backed interactive approval gates when `approvalMode === "ask"`
 * - Enforces `modelMatch: "exact"` in `GenerationTask.beforeProviderRequest`
 * - Injects `AGENTS.md` / `CLAUDE.md` project context + custom system prompts via sections
 */
export function createDaemonPolicyExtension(callbacks: PolicyExtensionCallbacks = {}): Extension {
  const inFlightMetaSnapshots = new Map<string, Promise<DaemonConversationMeta | undefined>>();
  return defineExtension({
    name: "fabric-daemon-policy",
    sections: [
      section("environment", async (input, context) => {
        const meta = await readFabricMetaCoalesced(
          inFlightMetaSnapshots,
          (doc, id, ctx) => input.read.snapshot(doc, id, ctx),
          input.conversationId,
          context as never,
        );
        const cwd = input.agent.cwd ?? meta?.cwd;
        const lines: string[] = [];
        if (cwd) lines.push(`Current working directory: ${cwd}`);
        if (meta?.name && meta.kind !== "session") {
          lines.push(`Participant identity: ${meta.name} (${meta.kind}, id: ${meta.externalId})`);
        }
        if (meta?.systemPrompt?.trim()) lines.push("", meta.systemPrompt.trim());
        if (meta?.appendSystemPrompt?.trim()) lines.push("", meta.appendSystemPrompt.trim());
        if (meta?.schema) {
          lines.push(
            "",
            `Your final response must contain only JSON matching this schema, without Markdown fences:\n${JSON.stringify(meta.schema, null, 2)}`,
          );
        }
        return lines.length > 0 ? lines.join("\n") : undefined;
      }),
      section("project_context", async (input, context) => {
        const meta = await readFabricMetaCoalesced(
          inFlightMetaSnapshots,
          (doc, id, ctx) => input.read.snapshot(doc, id, ctx),
          input.conversationId,
          context as never,
        );
        if (!meta || meta.projectContext === false) return undefined;
        const cwd = input.agent.cwd ?? meta.cwd;
        const files = loadProjectContextFiles(cwd, meta.projectRoot);
        if (files.length === 0) return undefined;
        return files.map((file) => `## ${file.path}\n\n${file.content}`).join("\n\n");
      }),
      section("observations", async (input, context) => {
        if (!callbacks.agentDir) return undefined;
        const meta = await readFabricMetaCoalesced(
          inFlightMetaSnapshots,
          (doc, id, ctx) => input.read.snapshot(doc, id, ctx),
          input.conversationId,
          context as never,
        );
        if (!meta || meta.projectContext === false) return undefined;
        const cwd = meta.projectRoot ?? meta.cwd;
        if (!cwd) return undefined;
        return formatDaemonObservationsSection({
          agentDir: callbacks.agentDir,
          cwd: meta.cwd,
          ...(meta.projectRoot ? { projectRoot: meta.projectRoot } : {}),
        });
      }),
      section("skills", async (input, context) => {
        const meta = await readFabricMetaCoalesced(
          inFlightMetaSnapshots,
          (doc, id, ctx) => input.read.snapshot(doc, id, ctx),
          input.conversationId,
          context as never,
        );
        if (!meta?.childSkills || meta.childSkills.catalog.length === 0) return undefined;
        return formatChildSkillsSection(meta.childSkills.catalog);
      }),
    ],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (!meta) return undefined;

          // 1. Evaluate write confinement + approval gate via compiled gdp-wired `daemonApprovalStep`.
          const denial = meta.writePolicy
            ? writePolicyDenial(meta.writePolicy, call.name, call.arguments, meta.cwd || process.cwd())
            : undefined;
          const initial = stepDaemonApproval("None", {
            type: "Request",
            writeDenied: denial !== undefined,
            requiresApproval: meta.approvalMode === "ask" && MUTATING_TOOLS.has(call.name),
            isNested: Boolean(call.parent),
          });
          if (initial.action === "Block") {
            return { block: denial ?? `Blocked ${call.name} by conversation policy` };
          }
          if (initial.action === "Park") {
            const key = createHash("sha256")
              .update(`${api.taskId}:${call.id}:${call.name}:${JSON.stringify(call.arguments)}`)
              .digest("hex")
              .slice(0, 24);
            const state = await api.readSignal(DaemonApprovalSignal, key, context);
            const until = await api.memo<number>(`approval.until.${key}`, api.now() + APPROVAL_TIMEOUT_MS, context);
            if (state === undefined) {
              callbacks.onApprovalRequested?.({
                conversationId: meta.externalId || String(api.conversationId),
                taskId: Number(api.taskId),
                key,
                toolName: call.name,
                arguments: (call.arguments ?? {}) as Record<string, unknown>,
                reason: `Approve ${call.name} call`,
                requestedAt: api.now(),
              });
              return { sleep: { signals: [DaemonApprovalSignal.key(key)], until } };
            }
            const resolved = stepDaemonApproval(
              "Pending",
              state.kind === "expired"
                ? { type: "Expire" }
                : state.value.allow
                  ? { type: "Approve" }
                  : { type: "Deny" },
            );
            if (resolved.action === "Block") {
              return {
                block:
                  state.kind === "expired"
                    ? `Approval for ${call.name} timed out`
                    : (state.value.reason ?? `User denied ${call.name}`),
              };
            }
          }
          return undefined;
        },
        afterTool: async (call, result, api, context) => {
          if (callbacks.workspaceCache && MUTATING_TOOLS.has(call.name)) {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            callbacks.workspaceCache.invalidateOnToolMutation(
              meta?.cwd || process.cwd(),
              call.name,
              call.arguments as Record<string, unknown> | undefined,
            );
          }
          return result;
        },
      }),
      hook(GenerationTask, {
        beforeProviderRequest: async (request, api, context) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (meta?.modelMatch === "exact" && meta.pinnedModel) {
            const actual = `${request.model.provider}/${request.model.id}`;
            if (actual !== meta.pinnedModel) {
              throw new Error(`Exact model pin violated: expected ${meta.pinnedModel}, got ${actual}`);
            }
          }
          return undefined;
        },
      }),
    ],
  });
}

/** Helper to safely narrow JsonObject payloads passed across providers. */
export const asJsonObject = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
