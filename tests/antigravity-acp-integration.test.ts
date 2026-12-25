import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExtensionContext,
  ExtensionRunner,
  RegisteredTool,
  SessionEntry,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  missingAntigravityGateTools,
  writePolicyDenial,
  type FabricWritePolicy,
} from "../src/agents/write-guard.js";
import { CapturedToolCatalog } from "../src/capture/catalog.js";
import { normalizeEntries } from "../src/compaction/normalize.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { FabricActionPolicyHooks } from "../src/core/action-policy-hooks.js";
import { FabricSessionApprovals } from "../src/core/approval-controller.js";
import {
  ANTIGRAVITY_INTERNAL_BRIDGE_TOOLS,
  resolveNativeToolSelection,
  workerCliToolsForModel,
} from "../src/core/child-tool-allowlist.js";
import { FabricDirectToolApproval } from "../src/core/direct-tool-approval.js";
import { extensionToolRosterGuidance } from "../src/core/system-guidance.js";
import {
  clearExtensionClassifierCache,
  discoverAndClassifyPiExtensions,
} from "../src/daemon/extension-classifier.js";

const tempDirs: string[] = [];

afterEach(() => {
  clearExtensionClassifierCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const mkRegisteredTool = (
  name: string,
  opts: { exposure?: "direct" | "hidden" | "model-only"; sourcePath?: string } = {},
): RegisteredTool =>
  ({
    definition: {
      name,
      label: name,
      description: `Tool ${name}`,
      parameters: { type: "object", properties: {} },
      ...(opts.exposure ? { exposure: opts.exposure } : {}),
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    },
    sourceInfo: {
      path: opts.sourcePath ?? "/extensions/pi-antigravity-bridge/index.ts",
      source: "pi-antigravity-bridge",
      scope: "user",
      origin: "top-level",
    },
  }) as unknown as RegisteredTool;

const mkToolInfo = (name: string, source = "pi-antigravity-bridge") => ({
  name,
  description: `Run ${name}`,
  parameters: { type: "object", properties: {} },
  exposure: "direct" as const,
  sourceInfo: {
    path: "/extensions/pi-antigravity-bridge/index.ts",
    source,
    scope: "user" as const,
    origin: "top-level" as const,
  },
});

const mkToolCallEvent = (
  toolName: string,
  input: Record<string, unknown> = {},
): ToolCallEvent => ({
  type: "tool_call",
  toolCallId: `call-${toolName}`,
  toolName,
  input,
});

const noUiContext = {
  cwd: process.cwd(),
  hasUI: false,
  mode: "print",
} as ExtensionContext;

describe("Antigravity ACP integration", () => {
  describe("1. CapturedToolCatalog and <fabric> roster guidance exclusion", () => {
    it("excludes internal bridge tools and model-only tools while keeping real agy web tools", () => {
      const catalog = new CapturedToolCatalog();
      const runner = {} as ExtensionRunner;
      const registered: RegisteredTool[] = [
        mkRegisteredTool("antigravity"),
        mkRegisteredTool("agy_bash"),
        mkRegisteredTool("agy_write"),
        mkRegisteredTool("agy_edit"),
        mkRegisteredTool("agy_read"),
        mkRegisteredTool("agy_tool"),
        mkRegisteredTool("custom_model_only", { exposure: "model-only" }),
        mkRegisteredTool("agy_web_search"),
        mkRegisteredTool("agy_read_url"),
      ];

      catalog.replace(registered, runner, DEFAULT_FABRIC_CONFIG.capture, "/extensions/pi-fabric/index.ts");

      const capturedNames = catalog.list().map((entry) => entry.name);
      expect(capturedNames).toEqual(["agy_read_url", "agy_web_search"]);
      for (const internal of ANTIGRAVITY_INTERNAL_BRIDGE_TOOLS) {
        expect(catalog.get(internal)).toBeUndefined();
      }
      expect(catalog.get("custom_model_only")).toBeUndefined();

      const guidance = extensionToolRosterGuidance(
        [
          ...registered.map((r) => ({
            name: r.definition.name,
            exposure: r.definition.exposure,
            sourceInfo: r.sourceInfo,
          })),
        ],
        new Set(["read", "write", "edit", "bash"]),
      );
      expect(guidance).toBeDefined();
      expect(guidance).toContain("- pi-antigravity-bridge: agy_read_url, agy_web_search");
      const rosterNames = guidance!.split("\n").slice(1).flatMap((line) =>
        line.split(": ")[1]?.split(", ") ?? [],
      );
      expect(rosterNames).toEqual(["agy_read_url", "agy_web_search"]);
      for (const internal of ANTIGRAVITY_INTERNAL_BRIDGE_TOOLS) {
        expect(rosterNames).not.toContain(internal);
      }
      expect(rosterNames).not.toContain("custom_model_only");
    });
  });

  describe("2. Capture risk defaults", () => {
    it("ships default capture.risks entries for all Antigravity bridge tools", () => {
      expect(DEFAULT_FABRIC_CONFIG.capture.risks).toMatchObject({
        agy_read: "read",
        agy_write: "write",
        agy_edit: "write",
        agy_bash: "execute",
        agy_tool: "execute",
        antigravity: "read",
      });
    });
  });

  describe("3. Direct tool approval parity (policy hooks + headless decisions)", () => {
    it("consults action policy hooks with caller='direct' when approvals.policyHooks is true", async () => {
      const config = structuredClone(DEFAULT_FABRIC_CONFIG);
      config.approvals.execute = "allow";
      config.approvals.policyHooks = true;

      const hooks = new FabricActionPolicyHooks();
      const seenCallers: string[] = [];
      hooks.register("deny-agy-bash", (input) => {
        seenCallers.push(input.context.caller);
        if (input.action.name === "agy_bash") {
          return { decision: "deny", reason: "blocked by direct policy hook" };
        }
        return undefined;
      });

      const approval = new FabricDirectToolApproval(
        { getAllTools: () => [mkToolInfo("agy_bash")] } as never,
        () => config,
        new FabricSessionApprovals(),
        undefined,
        undefined,
        { actionPolicyHooks: hooks },
      );

      await expect(
        approval.approve(mkToolCallEvent("agy_bash", { command: "rm -rf /" }), noUiContext),
      ).rejects.toThrow("blocked by direct policy hook");
      expect(seenCallers).toEqual(["direct"]);
    });

    it("ignores action policy hooks when approvals.policyHooks is false", async () => {
      const config = structuredClone(DEFAULT_FABRIC_CONFIG);
      config.approvals.execute = "allow";
      config.approvals.policyHooks = false;

      const hooks = new FabricActionPolicyHooks();
      const spy = vi.fn(() => ({ decision: "deny" as const, reason: "should not run" }));
      hooks.register("unused-hook", spy);

      const approval = new FabricDirectToolApproval(
        { getAllTools: () => [mkToolInfo("agy_bash")] } as never,
        () => config,
        new FabricSessionApprovals(),
        undefined,
        undefined,
        { actionPolicyHooks: hooks },
      );

      await expect(
        approval.approve(mkToolCallEvent("agy_bash", { command: "echo ok" }), noUiContext),
      ).resolves.toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    });

    it("routes headless direct approvals through headlessApproval when approvals.headless is 'decision'", async () => {
      const config = structuredClone(DEFAULT_FABRIC_CONFIG);
      config.approvals.execute = "ask";
      config.approvals.headless = "decision";

      const headlessAllow = vi.fn(async () => true);
      const allowApproval = new FabricDirectToolApproval(
        { getAllTools: () => [mkToolInfo("agy_bash")] } as never,
        () => config,
        new FabricSessionApprovals(),
        undefined,
        undefined,
        { headlessApproval: headlessAllow },
      );

      await expect(
        allowApproval.approve(mkToolCallEvent("agy_bash", { command: "echo hi" }), noUiContext),
      ).resolves.toBeUndefined();
      expect(headlessAllow).toHaveBeenCalledOnce();
      expect(headlessAllow).toHaveBeenCalledWith(
        expect.objectContaining({ ref: "extensions.agy_bash", risk: "execute" }),
        noUiContext,
        undefined,
        undefined,
      );

      const headlessDeny = vi.fn(async () => false);
      const denyApproval = new FabricDirectToolApproval(
        { getAllTools: () => [mkToolInfo("agy_bash")] } as never,
        () => config,
        new FabricSessionApprovals(),
        undefined,
        undefined,
        { headlessApproval: headlessDeny },
      );

      await expect(
        denyApproval.approve(mkToolCallEvent("agy_bash", { command: "echo hi" }), noUiContext),
      ).rejects.toThrow("extensions.agy_bash approval was denied, cancelled, or expired");
    });

    it("cancels a pending headless direct approval immediately when context.signal aborts", async () => {
      const config = structuredClone(DEFAULT_FABRIC_CONFIG);
      config.approvals.execute = "ask";
      config.approvals.headless = "decision";

      const ac = new AbortController();
      let observedSignal: AbortSignal | undefined;
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      const headlessWait = vi.fn(
        (_action, _ctx, _reason, signal?: AbortSignal) =>
          new Promise<boolean>((_resolve, reject) => {
            observedSignal = signal;
            markEntered();
            signal?.addEventListener("abort", () => reject(new Error("aborted-wait")), { once: true });
          }),
      );

      const approval = new FabricDirectToolApproval(
        { getAllTools: () => [mkToolInfo("agy_bash")] } as never,
        () => config,
        new FabricSessionApprovals(),
        undefined,
        undefined,
        { headlessApproval: headlessWait },
      );

      const ctxWithSignal = { ...noUiContext, signal: ac.signal } as ExtensionContext;
      const pending = approval.approve(mkToolCallEvent("agy_bash", { command: "sleep 1" }), ctxWithSignal);
      await entered;
      ac.abort(new Error("user cancelled"));
      await expect(pending).rejects.toThrow(/abort|cancel/i);
      expect(observedSignal).toBe(ac.signal);
      expect(observedSignal?.aborted).toBe(true);
    });
  });

  describe("4. Write-guard confinement and worker --tools allowance", () => {
    it("confines agy_write, agy_edit, agy_read, agy_bash, and fails closed on agy_tool", () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-agy-wg-"));
      tempDirs.push(root);
      const work = path.join(root, "work");
      const secrets = path.join(root, "secrets");
      fs.mkdirSync(work, { recursive: true });
      fs.mkdirSync(secrets, { recursive: true });

      const confinedPolicy: FabricWritePolicy = {
        readOnly: false,
        writableRoots: [work],
        shell: "deny",
        deniedReadRoots: [secrets],
      };

      // agy_write / agy_edit with TargetFile and AbsolutePath
      expect(writePolicyDenial(confinedPolicy, "agy_write", { TargetFile: path.join(work, "a.ts") }, work)).toBeUndefined();
      expect(writePolicyDenial(confinedPolicy, "agy_edit", { AbsolutePath: path.join(work, "b.ts") }, work)).toBeUndefined();
      expect(writePolicyDenial(confinedPolicy, "agy_write", { TargetFile: path.join(root, "outside.ts") }, work)).toMatch(/outside writable roots/);
      expect(writePolicyDenial(confinedPolicy, "agy_edit", {}, work)).toMatch(/no path argument/);
      expect(writePolicyDenial({ ...confinedPolicy, readOnly: true }, "agy_write", { TargetFile: path.join(work, "a.ts") }, work)).toMatch(/read-only/);

      // agy_read under deniedReadRoots and missing path
      expect(writePolicyDenial(confinedPolicy, "agy_read", { AbsolutePath: path.join(secrets, "key.pem") }, work)).toMatch(/denied read root/);
      expect(writePolicyDenial(confinedPolicy, "agy_read", { TargetFile: path.join(secrets, "key.pem") }, work)).toMatch(/denied read root/);
      expect(writePolicyDenial(confinedPolicy, "agy_read", {}, work)).toMatch(/no path argument/);
      expect(writePolicyDenial(confinedPolicy, "agy_read", { AbsolutePath: path.join(work, "ok.ts") }, work)).toBeUndefined();

      // agy_bash
      expect(writePolicyDenial(confinedPolicy, "agy_bash", { command: "ls" }, work)).toMatch(/shell: "unconfined"/);
      expect(writePolicyDenial({ ...confinedPolicy, shell: "unconfined" }, "agy_bash", { command: "ls" }, work)).toBeUndefined();

      // agy_tool always fails closed under any active Fabric write policy (including writableRoots with shell: "unconfined")
      expect(writePolicyDenial({ readOnly: true, writableRoots: [], shell: "unconfined" }, "agy_tool", {}, work)).toMatch(/cannot be confined/);
      expect(writePolicyDenial({ readOnly: false, writableRoots: [work], shell: "deny" }, "agy_tool", {}, work)).toMatch(/cannot be confined/);
      expect(writePolicyDenial({ readOnly: false, writableRoots: [work], shell: "unconfined", deniedReadRoots: [secrets] }, "agy_tool", {}, work)).toMatch(/cannot be confined/);
      expect(writePolicyDenial({ readOnly: false, writableRoots: [work], shell: "unconfined" }, "agy_tool", {}, work)).toMatch(/cannot be confined/);

      // missingAntigravityGateTools detects incomplete bridge gate coverage (e.g. gateTools="changes" missing agy_read/agy_tool)
      expect(missingAntigravityGateTools(["agy_bash", "agy_write", "agy_edit"])).toEqual(["agy_read", "agy_tool"]);
      expect(missingAntigravityGateTools(["agy_bash", "agy_write", "agy_edit", "agy_read", "agy_tool"])).toEqual([]);
    });

    it("appends deduplicated Antigravity bridge tools and preserves mandatory order over relative exclusions", () => {
      expect(workerCliToolsForModel(["read", "agy_bash"], "antigravity/claude-sonnet-4")).toEqual([
        "read",
        "agy_bash",
        "antigravity",
        "agy_write",
        "agy_edit",
        "agy_read",
        "agy_tool",
      ]);
      expect(workerCliToolsForModel(["+read"], "antigravity/gemini-2.5-pro")).toEqual([
        "+read",
        "+antigravity",
        "+agy_bash",
        "+agy_write",
        "+agy_edit",
        "+agy_read",
        "+agy_tool",
      ]);
      const relativeWithExclusion = workerCliToolsForModel(
        ["+read", "+agy_bash", "-agy_bash"],
        "antigravity/gemini-2.5-pro",
      );
      expect(relativeWithExclusion.lastIndexOf("+agy_bash")).toBeGreaterThan(
        relativeWithExclusion.lastIndexOf("-agy_bash"),
      );
      const resolved = resolveNativeToolSelection(
        relativeWithExclusion,
        ["read", "write", ...ANTIGRAVITY_INTERNAL_BRIDGE_TOOLS],
      );
      expect(resolved.active).toContain("agy_bash");
      expect(resolved.active).toContain("agy_read");
      expect(workerCliToolsForModel([], "antigravity/claude-sonnet-4")).toEqual([]);
      expect(workerCliToolsForModel(["read", "write"], "anthropic/claude-sonnet-4")).toEqual([
        "read",
        "write",
      ]);
    });
  });

  describe("5. Daemon extension classifier generic type arguments", () => {
    it("detects registerEntryRenderer<NativeDisplayEvent> and classifies interactive vs headless correctly", () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-agy-classifier-"));
      tempDirs.push(root);
      const agentDir = path.join(root, "agent");
      const cwd = path.join(root, "work");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      const extFile = path.join(root, "agy-bridge.ts");
      fs.writeFileSync(
        extFile,
        `export default function (pi) {\n  pi.registerProvider<AgyConfig>("antigravity", {});\n  pi.registerTool<AgyArgs>({ name: "agy_web_search" });\n  pi.registerEntryRenderer<NativeDisplayEvent>("agy-native-event", () => null);\n}\n`,
      );

      const interactive = discoverAndClassifyPiExtensions(cwd, agentDir, {
        extraPaths: [extFile],
        isInteractive: true,
      });
      expect(interactive.extensions[0]?.capabilities.registersProvider).toBe(true);
      expect(interactive.extensions[0]?.capabilities.hasCustomTools).toBe(true);
      expect(interactive.extensions[0]?.capabilities.hasCustomTuiRenderer).toBe(true);
      expect(interactive.extensions[0]?.disposition).toBe("RequireIsolatedWorker");

      const headless = discoverAndClassifyPiExtensions(cwd, agentDir, {
        extraPaths: [extFile],
        isInteractive: false,
      });
      expect(headless.extensions[0]?.capabilities.hasCustomTuiRenderer).toBe(true);
      expect(headless.extensions[0]?.disposition).toBe("BridgeScoped");
    });
  });

  describe("6. Compaction normalization for agy-native-event entries", () => {
    it("normalizes completed non-MCP file and command events while excluding internal artifacts", () => {
      const entries: SessionEntry[] = [
        {
          type: "custom",
          id: "e1",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          customType: "agy-native-event",
          data: {
            name: "view_file",
            status: "completed",
            callId: "c1",
            path: "/repo/src/app.ts",
            output: "export function main() {}",
          },
        },
        {
          type: "custom",
          id: "e2",
          parentId: "e1",
          timestamp: "2026-01-01T00:00:01.000Z",
          customType: "agy-native-event",
          data: {
            name: "replace_file_content",
            status: "completed",
            callId: "c2",
            path: "/repo/src/app.ts",
          },
        },
        {
          type: "custom",
          id: "e3",
          parentId: "e2",
          timestamp: "2026-01-01T00:00:02.000Z",
          customType: "agy-native-event",
          data: {
            name: "write_to_file",
            status: "completed",
            callId: "c3",
            path: "/repo/src/new.ts",
          },
        },
        {
          type: "custom",
          id: "e4",
          parentId: "e3",
          timestamp: "2026-01-01T00:00:03.000Z",
          customType: "agy-native-event",
          data: {
            name: "run_command",
            status: "completed",
            callId: "c4",
            command: "bun test",
            exitCode: 1,
            output: "1 failed",
          },
        },
        // Excluded: internal brain artifact
        {
          type: "custom",
          id: "e5",
          parentId: "e4",
          timestamp: "2026-01-01T00:00:04.000Z",
          customType: "agy-native-event",
          data: {
            name: "write_to_file",
            status: "completed",
            path: "/home/user/.gemini/antigravity/brain/conv-1/task.md",
          },
        },
        // Excluded: internal .system_generated artifact
        {
          type: "custom",
          id: "e6",
          parentId: "e5",
          timestamp: "2026-01-01T00:00:05.000Z",
          customType: "agy-native-event",
          data: {
            name: "view_file",
            status: "completed",
            path: "/home/user/.gemini/.system_generated/logs/out.txt",
          },
        },
        // Excluded: started status
        {
          type: "custom",
          id: "e7",
          parentId: "e6",
          timestamp: "2026-01-01T00:00:06.000Z",
          customType: "agy-native-event",
          data: {
            name: "view_file",
            status: "started",
            path: "/repo/src/ignored.ts",
          },
        },
        // Excluded: MCP event
        {
          type: "custom",
          id: "e8",
          parentId: "e7",
          timestamp: "2026-01-01T00:00:07.000Z",
          customType: "agy-native-event",
          data: {
            name: "read_resource",
            mcpServer: "github",
            status: "completed",
            path: "/repo/src/mcp.ts",
          },
        },
        // Excluded: non-file native tools with path argument must not become fictitious reads
        {
          type: "custom",
          id: "e9",
          parentId: "e8",
          timestamp: "2026-01-01T00:00:08.000Z",
          customType: "agy-native-event",
          data: {
            name: "list_directory",
            status: "completed",
            path: "/repo/src",
          },
        },
        {
          type: "custom",
          id: "e10",
          parentId: "e9",
          timestamp: "2026-01-01T00:00:09.000Z",
          customType: "agy-native-event",
          data: {
            name: "grep_search",
            status: "completed",
            path: "/repo/src",
          },
        },
      ];

      const events = normalizeEntries(entries);

      expect(events).toEqual([
        expect.objectContaining({
          kind: "toolCall",
          entryId: "e1",
          toolCallId: "c1",
          name: "read",
          args: { path: "/repo/src/app.ts" },
        }),
        expect.objectContaining({
          kind: "toolResult",
          entryId: "e1",
          toolCallId: "c1",
          toolName: "read",
          isError: false,
          symbols: ["main"],
        }),
        expect.objectContaining({
          kind: "toolCall",
          entryId: "e2",
          toolCallId: "c2",
          name: "edit",
          args: { path: "/repo/src/app.ts" },
        }),
        expect.objectContaining({
          kind: "toolResult",
          entryId: "e2",
          toolCallId: "c2",
          toolName: "edit",
          isError: false,
        }),
        expect.objectContaining({
          kind: "toolCall",
          entryId: "e3",
          toolCallId: "c3",
          name: "write",
          args: { path: "/repo/src/new.ts" },
        }),
        expect.objectContaining({
          kind: "toolResult",
          entryId: "e3",
          toolCallId: "c3",
          toolName: "write",
          isError: false,
        }),
        expect.objectContaining({
          kind: "bash",
          entryId: "e4",
          toolCallId: "c4",
          command: "bun test",
          isError: true,
          exitCode: 1,
          error: "1 failed",
        }),
      ]);
    });

    it("preserves ordinary project /brain/ directories while filtering Antigravity-owned brain and .system_generated artifacts", () => {
      const entries: SessionEntry[] = [
        // Must be preserved: normal project directory named "brain"
        {
          type: "custom",
          id: "b1",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          customType: "agy-native-event",
          data: {
            callId: "cb1",
            name: "view_file",
            status: "completed",
            path: "/repo/src/brain/model.ts",
          },
        },
        {
          type: "custom",
          id: "b2",
          parentId: "b1",
          timestamp: "2026-01-01T00:00:01.000Z",
          customType: "agy-native-event",
          data: {
            callId: "cb2",
            name: "edit_file",
            status: "completed",
            path: "/repo/packages/brain/index.ts",
          },
        },
        // Must be excluded: Antigravity-owned brain trees (unix + windows) and .system_generated
        {
          type: "custom",
          id: "b3",
          parentId: "b2",
          timestamp: "2026-01-01T00:00:02.000Z",
          customType: "agy-native-event",
          data: {
            callId: "cb3",
            name: "view_file",
            status: "completed",
            path: "/home/user/.gemini/antigravity/brain/conv-1/task.md",
          },
        },
        {
          type: "custom",
          id: "b4",
          parentId: "b3",
          timestamp: "2026-01-01T00:00:03.000Z",
          customType: "agy-native-event",
          data: {
            callId: "cb4",
            name: "write_to_file",
            status: "completed",
            path: "C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\conv-1\\plan.md",
          },
        },
        {
          type: "custom",
          id: "b5",
          parentId: "b4",
          timestamp: "2026-01-01T00:00:04.000Z",
          customType: "agy-native-event",
          data: {
            callId: "cb5",
            name: "view_file",
            status: "completed",
            path: "/tmp/staged/antigravity-acp/brain/conv-2/notes.md",
          },
        },
        {
          type: "custom",
          id: "b6",
          parentId: "b5",
          timestamp: "2026-01-01T00:00:05.000Z",
          customType: "agy-native-event",
          data: {
            callId: "cb6",
            name: "view_file",
            status: "completed",
            path: "/home/user/.gemini/antigravity-acp/.system_generated/steps/4/content.md",
          },
        },
      ];

      const events = normalizeEntries(entries);
      expect(events).toEqual([
        expect.objectContaining({
          kind: "toolCall",
          entryId: "b1",
          toolCallId: "cb1",
          name: "read",
          args: { path: "/repo/src/brain/model.ts" },
        }),
        expect.objectContaining({
          kind: "toolResult",
          entryId: "b1",
          toolCallId: "cb1",
          toolName: "read",
          isError: false,
        }),
        expect.objectContaining({
          kind: "toolCall",
          entryId: "b2",
          toolCallId: "cb2",
          name: "edit",
          args: { path: "/repo/packages/brain/index.ts" },
        }),
        expect.objectContaining({
          kind: "toolResult",
          entryId: "b2",
          toolCallId: "cb2",
          toolName: "edit",
          isError: false,
        }),
      ]);
    });
  });
});
