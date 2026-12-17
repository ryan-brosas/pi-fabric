// Daemon-only bridge exposing Fabric memory (recall/observe/observations) to durable programs
// and the policy extension's observations prompt section. Not reachable from dist/extension.js.
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_FABRIC_CONFIG } from "../config.js";
import { FabricMetaDoc, readFabricMeta } from "./policy-extension.js";
import { formatObservationsForPrompt } from "../memory/observations.js";
import { FabricDurableRefusal, type FabricDurableActionEntry, type FabricDurableProvider } from "../durable-extension.js";
import type { FabricInvocationContext } from "../protocol.js";
import type { MemoryProvider } from "../providers/memory-provider.js";

const MAX_MEMORY_PROVIDER_INSTANCES = 8;
const MAX_OBSERVATION_SECTION_CACHE = 64;
const REPEATABLE_ACTIONS = ["recall", "expand", "outline", "sessions", "observations"] as const;
const ALL_ACTIONS = [...REPEATABLE_ACTIONS, "observe"] as const;

export interface DaemonMemoryProviderOptions {
  agentDir: string;
  defaultCwd: string;
}

/** Resolve the repo root observations/memory attach to: worktree agents use the real project root. */
export const resolveMemoryCwd = (
  meta: { projectRoot?: string; cwd?: string } | undefined,
  defaultCwd: string,
): string => meta?.projectRoot || meta?.cwd || defaultCwd;

/** Durable `memory.*` provider bound per (projectRoot, sessionId); provider instances are cached with a small cap. */
export function createDaemonMemoryProvider(options: DaemonMemoryProviderOptions): FabricDurableProvider {
  const instances = new Map<string, Promise<MemoryProvider>>();

  const getProvider = (cwd: string, sessionId: string | undefined): Promise<MemoryProvider> => {
    const key = `${path.resolve(cwd)}\0${sessionId ?? ""}`;
    const existing = instances.get(key);
    if (existing) {
      instances.delete(key);
      instances.set(key, existing);
      return existing;
    }
    const created = (async () => {
      const { MemoryProvider: Provider } = await import("../providers/memory-provider.js");
      return new Provider({
        agentDir: options.agentDir,
        cwd,
        config: DEFAULT_FABRIC_CONFIG.memory,
        ...(sessionId ? { sessionId } : {}),
      });
    })();
    created.catch(() => {
      if (instances.get(key) === created) instances.delete(key);
    });
    instances.set(key, created);
    while (instances.size > MAX_MEMORY_PROVIDER_INSTANCES) {
      const oldest = instances.keys().next().value;
      if (oldest === undefined) break;
      instances.delete(oldest);
    }
    return created;
  };

  const actions: Record<string, FabricDurableActionEntry> = {};
  for (const action of ALL_ACTIONS) {
    actions[action] = {
      repeatable: (REPEATABLE_ACTIONS as readonly string[]).includes(action),
      run: async (args, { api, context }) => {
        const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
        if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
        const cwd = resolveMemoryCwd(meta, options.defaultCwd);
        const provider = await getProvider(cwd, meta.externalId || String(api.conversationId));
        const invocation = {
          cwd,
          signal: context.abortSignal,
          parentToolCallId: "daemon-memory",
          nestedToolCallId: action,
          extensionContext: {} as FabricInvocationContext["extensionContext"],
          ...(meta.scope ? { scope: meta.scope } : {}),
          update: () => undefined,
        } satisfies FabricInvocationContext;
        try {
          const prepared = provider.prepareArguments(action, { ...args });
          return await provider.invoke(action, prepared, invocation);
        } catch (error) {
          throw new FabricDurableRefusal(error instanceof Error ? error.message : String(error));
        }
      },
    };
  }

  return {
    description: "Cross-session memory (recall, expand, outline, sessions) and project observations (observe, observations)",
    actions,
  };
}

interface FileStamp {
  exists: boolean;
  mtimeMs: number;
  size: number;
}

interface CachedObservationsSection {
  stamps: FileStamp[];
  value: string | undefined;
}

const observationsSectionCache = new Map<string, CachedObservationsSection>();

const stampFile = (file: string): FileStamp => {
  if (!fs.existsSync(file)) return { exists: false, mtimeMs: 0, size: 0 };
  try {
    const st = fs.statSync(file);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0 };
  }
};

const sameStamps = (a: readonly FileStamp[], b: readonly FileStamp[]): boolean =>
  a.length === b.length &&
  a.every((s, i) => s.exists === b[i]!.exists && s.mtimeMs === b[i]!.mtimeMs && s.size === b[i]!.size);

export interface DaemonObservationsSectionInput {
  agentDir: string;
  cwd: string;
  projectRoot?: string;
  maxItems?: number;
  maxChars?: number;
}

/**
 * Prompt-ready `<fabric_observations>` block for a daemon conversation, or undefined when there is nothing to show.
 * A cheap exists+stat check gates the JSONL read, and results are reused until a store file changes.
 */
export function formatDaemonObservationsSection(input: DaemonObservationsSectionInput): string | undefined {
  const cwd = input.projectRoot || input.cwd;
  if (!cwd || !input.agentDir) return undefined;
  const stamps = [
    stampFile(path.join(input.agentDir, "fabric", "observations.jsonl")),
    stampFile(path.join(cwd, ".pi", "fabric", "observations.jsonl")),
  ];
  if (!stamps.some((s) => s.exists && s.size > 0)) return undefined;

  const maxItems = input.maxItems ?? 8;
  const maxChars = input.maxChars ?? 2000;
  const key = `${path.resolve(input.agentDir)}\0${path.resolve(cwd)}\0${maxItems}\0${maxChars}`;
  const cached = observationsSectionCache.get(key);
  if (cached && sameStamps(cached.stamps, stamps)) {
    observationsSectionCache.delete(key);
    observationsSectionCache.set(key, cached);
    return cached.value;
  }
  let value: string | undefined;
  try {
    value = formatObservationsForPrompt({ agentDir: input.agentDir, cwd, maxItems, maxChars });
  } catch {
    value = undefined;
  }
  observationsSectionCache.delete(key);
  observationsSectionCache.set(key, { stamps, value });
  while (observationsSectionCache.size > MAX_OBSERVATION_SECTION_CACHE) {
    const oldest = observationsSectionCache.keys().next().value;
    if (oldest === undefined) break;
    observationsSectionCache.delete(oldest);
  }
  return value;
}
