import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext, ExtensionRunner, Theme, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { CapturedToolCatalog } from "../src/capture/catalog.js";
import { runFabricCli } from "../src/cli/index.js";
import {
  COMPACTION_FOLD_ENTRY_TYPE,
  mutateCompactionFolds,
  readCompactionFoldLedger,
} from "../src/compaction/fold.js";
import { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } from "../src/config.js";
import { ActionRegistry, scoreActionSearchCorpus } from "../src/core/action-registry.js";
import { ApprovalController, FabricSessionApprovals } from "../src/core/approval-controller.js";
import { classifyShellCommandDeterministically } from "../src/core/auto-approval-classifier.js";
import { CompactController } from "../src/core/compact-controller.js";
import { FabricDirectToolApproval } from "../src/core/direct-tool-approval.js";
import { lineHash } from "../src/core/hashline.js";
import type { SharedDaemonHostedRunner } from "../src/daemon/hosted-runner.js";
import { setSharedDaemonRunnerFactory } from "../src/daemon/runner-factory.js";
import { appendObservation, formatObservationsForPrompt, supersedeObservation } from "../src/memory/observations.js";
import { PrewalkController } from "../src/prewalk/controller.js";
import { settleInPlacePrewalk } from "../src/prewalk/return.js";
import { AGENTS_ACTION_DESCRIPTORS } from "../src/providers/agents-actions.js";
import { CompactProvider } from "../src/providers/compact-provider.js";
import { PiToolsProvider } from "../src/providers/pi-tools-provider.js";
import { buildPrewalkSection } from "../src/ui/settings-sections-agents.js";
import { buildApprovalsSection } from "../src/ui/settings-sections-execution.js";
import type { SectionSubmenu } from "../src/ui/settings-submenus.js";
import { buildPartial, coerceValue } from "../src/ui/settings-values.js";
import { acceptCompactionFoldRange } from "../src/verified/policy.js";

const tempRoots: string[] = [];
const managers: AgentManager[] = [];

const mkTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.allSettled(managers.splice(0).map((manager) => manager.close()));
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 5C fixes", () => {
  it("5C.1: returns actionable provider hint on describe(provider) and caches BM25 features", async () => {
    const registry = new ActionRegistry();
    registry.register({
      name: "alpha",
      description: "Alpha capability provider",
      list: async () => [
        { name: "run", description: "Run alpha task", risk: "read", inputSchema: { type: "object" } },
        { name: "status", description: "Check alpha status", risk: "read", inputSchema: { type: "object" } },
      ],
      describe: async (name) => ({
        name,
        description: `Alpha ${name}`,
        risk: "read",
        inputSchema: { type: "object" },
      }),
      invoke: async () => ({ ok: true }),
    });

    const ctx = {
      cwd: process.cwd(),
      signal: undefined,
      parentToolCallId: "p",
      nestedToolCallId: "n",
      extensionContext: { cwd: process.cwd() } as ExtensionContext,
      update() {},
    };
    await expect(registry.describe("alpha", ctx)).rejects.toThrow(
      /Provider "alpha" is a namespace, not an action\. Available actions: alpha\.run, alpha\.status\. Call describe\("alpha\.run"\) instead\./,
    );

    const actions = await registry.list({}, ctx);
    const first = scoreActionSearchCorpus("alpha task", actions, () => "Alpha capability provider");
    const second = scoreActionSearchCorpus("alpha task", actions, () => "Alpha capability provider");
    expect(second).toEqual(first);
    expect(first[0]?.action.ref).toBe("alpha.run");
  });

  it("5C.2: exposes fallbackModels on agents.run/spawn and fails over hosted pi-durable startups", async () => {
    const root = mkTempDir("pi-fabric-wave5-hosted-");
    const runDesc = AGENTS_ACTION_DESCRIPTORS.find((d) => d.name === "run");
    const spawnDesc = AGENTS_ACTION_DESCRIPTORS.find((d) => d.name === "spawn");
    expect((runDesc?.inputSchema as { properties?: Record<string, unknown> })?.properties?.fallbackModels).toBeDefined();
    expect((spawnDesc?.inputSchema as { properties?: Record<string, unknown> })?.properties?.fallbackModels).toBeDefined();

    const seenModels: Array<{ model?: string; idempotencyKey?: string }> = [];
    let attempt = 0;

    const hostedAdapter: SharedDaemonHostedRunner = {
      id: "pi-durable",
      kind: "hosted",
      label: "Hosted Test",
      capabilities: {
        recursiveFabric: false,
        steer: false,
        followUp: false,
        persistentSessions: false,
        kernels: false,
        handoff: false,
        modelDiscovery: false,
        imageInput: false,
        compaction: false,
        questions: false,
        sleep: false,
        writePolicy: false,
      },
      prepare: (context) => ({ runId: context.id, ...(context.model ? { model: context.model } : {}) }),
      start: async (locator, context, reporter) => {
        attempt += 1;
        seenModels.push({
          ...(context.model ? { model: context.model } : {}),
          idempotencyKey: context.idempotencyKey,
        });
        const model = (locator as { model?: string }).model;
        if (attempt === 1) {
          reporter.fail({
            error: `429 Too Many Requests for ${model ?? "default"}`,
            retryable: true,
          });
          return;
        }
        reporter.finish({
          status: "completed",
          output: `hosted recovered on ${model}`,
        });
      },
      attach: async () => {},
      liveness: async () => "settled" as const,
      stop: async () => ({ confirmed: true }),
      close: () => {},
    };

    const sharedDaemonConfig = { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" as const };
    const restoreHosted = setSharedDaemonRunnerFactory(() => hostedAdapter);
    try {
      const manager = new AgentManager(
        root,
        { ...DEFAULT_FABRIC_CONFIG.agents, budgetUsd: 0, sessionExport: false, sharedDaemon: sharedDaemonConfig },
        {
          runRoot: root,
          preparePiModel: async (model) => model,
        },
      );
      managers.push(manager);

      const res = await manager.run({
        task: "Hosted failover test",
        runner: "pi-durable",
        model: "provider/primary",
        fallbackModels: ["provider/secondary"],
      });
      expect(res.status).toBe("completed");
      expect(res.text).toBe("hosted recovered on provider/secondary");
      expect(seenModels.map((entry) => entry.model)).toEqual(["provider/primary", "provider/secondary"]);
      expect(seenModels[1]?.idempotencyKey).not.toBe(seenModels[0]?.idempotencyKey);
    } finally {
      restoreHosted();
    }

    // Indeterminate failures must never restart hosted runs automatically.
    let seenIndeterminateStarts = 0;
    const indeterminateAdapter: SharedDaemonHostedRunner = {
      ...hostedAdapter,
      start: async () => {
        seenIndeterminateStarts += 1;
        throw new Error("503 Service Unavailable");
      },
    };
    const restoreStrict = setSharedDaemonRunnerFactory(() => indeterminateAdapter);
    try {
      const strictManager = new AgentManager(
        root,
        { ...DEFAULT_FABRIC_CONFIG.agents, budgetUsd: 0, sessionExport: false, sharedDaemon: sharedDaemonConfig },
        {
          runRoot: root,
          preparePiModel: async (model) => model,
        },
      );
      managers.push(strictManager);
      const strictRes = await strictManager.run({
        task: "Do not retry indeterminate",
        runner: "pi-durable",
        model: "provider/primary",
        fallbackModels: ["provider/secondary"],
      });
      expect(strictRes.status).toBe("failed");
      expect(strictRes.error).toContain("503");
      expect(seenIndeterminateStarts).toBe(1);
    } finally {
      restoreStrict();
    }
  });

  it("5C.3: enforces quote-aware shell classification and direct-tool taint escalation", async () => {
    expect(classifyShellCommandDeterministically(`grep -E 'foo|bar' src/a.ts`)).toMatchObject({
      decision: "allow",
      rule: "readonly-command",
    });
    expect(classifyShellCommandDeterministically(`rg "alpha|beta" src | wc -l`)).toMatchObject({
      decision: "allow",
      rule: "readonly-pipeline",
    });
    expect(classifyShellCommandDeterministically(`echo "$(whoami)"`).decision).toBe("defer");
    expect(classifyShellCommandDeterministically("echo `id`").decision).toBe("defer");
    expect(classifyShellCommandDeterministically(`echo 'unterminated`).decision).toBe("defer");
    expect(classifyShellCommandDeterministically(`cat <(ls)`).decision).toBe("defer");
    expect(classifyShellCommandDeterministically(`rm -rf /`).decision).toBe("escalate");

    const config = normalizeFabricConfig({
      approvals: { default: "allow", taintEscalation: true },
    });
    const sessionApprovals = new FabricSessionApprovals();
    const directApproval = new FabricDirectToolApproval(
      {
        getAllTools: () => [
          {
            name: "mcp_fetch",
            description: "Fetch remote doc",
            parameters: { type: "object", properties: {} },
            sourceInfo: { path: "/ext/mcp.ts", source: "mcp", scope: "temporary", origin: "top-level" },
          },
          {
            name: "bash",
            description: "Run bash",
            parameters: { type: "object", properties: {} },
            sourceInfo: { path: "<builtin:bash>", source: "builtin", scope: "temporary", origin: "top-level" },
          },
        ],
      } as never,
      () => config,
      sessionApprovals,
    );

    const noUiCtx = { cwd: process.cwd(), hasUI: false, mode: "print" } as ExtensionContext;
    await expect(
      directApproval.approve({ type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: "ls" } } as ToolCallEvent, noUiCtx),
    ).resolves.toBeUndefined();

    directApproval.observeToolResult({ toolName: "mcp_fetch", isError: false });
    expect(sessionApprovals.isTainted).toBe(true);

    await expect(
      directApproval.approve({ type: "tool_call", toolCallId: "t2", toolName: "bash", input: { command: "ls" } } as ToolCallEvent, noUiCtx),
    ).rejects.toThrow("pi.bash requires approval, but no interactive UI is available");

    // Also blocks Controller writes cleanly when tainted.
    const ctrl = new ApprovalController(config.approvals, noUiCtx, sessionApprovals);
    expect(
      ctrl.decidesWithoutInteraction({
        ref: "pi.write",
        provider: "pi",
        name: "write",
        description: "Write",
        inputSchema: {},
        risk: "write",
      }),
    ).toBe(false);
  });

  it("5C.4: formats bounded observations, routes hashline edit through runner events, and guards undefined tokens", async () => {
    const root = mkTempDir("pi-fabric-wave5-obs-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "project");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const ob1 = appendObservation({ agentDir, cwd, kind: "correction", scope: "project", content: "Old rule" });
    supersedeObservation({ agentDir, cwd, kind: "correction", scope: "project", content: "Use bun run build after edits", targetId: ob1.id });
    appendObservation({ agentDir, cwd, kind: "preference", scope: "global", content: "Prefer concise logs" });

    const formatted = formatObservationsForPrompt({ agentDir, cwd, maxItems: 5, maxChars: 400 });
    expect(formatted).toContain("<fabric_observations>");
    expect(formatted).toContain("Use bun run build after edits");
    expect(formatted).toContain("Prefer concise logs");
    expect(formatted).not.toContain("Old rule");
    expect(formatted!.length).toBeLessThanOrEqual(400);

    // Hashline edit emits full runner lifecycle events.
    const targetFile = path.join(cwd, "code.txt");
    fs.writeFileSync(targetFile, "one\ntwo\n", "utf8");
    const emitted: string[] = [];
    const fakeRunner: ExtensionRunner = {
      emit: async (event: { type: string }) => {
        emitted.push(event.type);
      },
      emitToolCall: async () => undefined,
      emitToolResult: async () => {
        emitted.push("tool_result");
        return undefined;
      },
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace([], fakeRunner, DEFAULT_FABRIC_CONFIG.capture, "/own/ext.ts");
    const provider = new PiToolsProvider(cwd, catalog, undefined, {
      powerShellToolDefinitionFactory: undefined,
      hashlineEnabled: () => true,
    });
    const h2 = lineHash("two");
    const result = await provider.invoke(
      "edit",
      { path: "code.txt", edits: [{ op: "replace", anchor: `2:${h2}`, content: "TWO" }] },
      {
        cwd,
        signal: undefined,
        parentToolCallId: "parent-1",
        nestedToolCallId: "nested-1",
        extensionContext: { cwd } as ExtensionContext,
        update() {},
      },
    );
    expect(result).toMatchObject({ ok: true, details: { applied: 1, hashline: true } });
    expect(fs.readFileSync(targetFile, "utf8")).toBe("one\nTWO\n");
    expect(emitted).toEqual([
      "tool_execution_start",
      "tool_result",
      "tool_execution_end",
    ]);

    // Prewalk return compaction stays skipped when compactOnReturnMinTokens > 0 and usage.tokens is undefined.
    const prewalk = new PrewalkController();
    prewalk.arm({ model: "anthropic/executor", sessionId: "s-prewalk", task: "Edit file" });
    prewalk.claim([{ ref: "pi.write", nestedToolCallId: "n", startedAt: 1, success: true }], "s-prewalk");
    prewalk.beginContinuation("c-1", "anthropic/main");
    prewalk.acceptContinuation("s-prewalk", "c-1");
    const compact = new CompactController();
    const compactFn = vi.fn();
    const fakeCtx = {
      sessionManager: { getSessionId: () => "s-prewalk", getBranch: () => [] },
      modelRegistry: { find: (p: string, id: string) => ({ provider: p, id }) },
      getContextUsage: () => ({ tokens: undefined }),
      compact: compactFn,
      ui: { setStatus: vi.fn(), notify: vi.fn() },
    } as unknown as ExtensionContext;
    const fakeExt = { setModel: vi.fn(async () => true) } as never;
    await expect(
      settleInPlacePrewalk(prewalk, fakeExt, fakeCtx, {
        compact,
        compactOnReturn: true,
        compactOnReturnMinTokens: 8_000,
      }),
    ).resolves.toBe(true);
    expect(compactFn).not.toHaveBeenCalled();
  });

  it("5C.5: proves foldRange kernel bounds, monotonic ids across clear, and owner checks", async () => {
    expect(
      acceptCompactionFoldRange(
        { start: 1, end: 3, messageCount: 5, prevMaxId: 0, nextId: 1, ownerOk: true, pairingSafe: true },
        [{ start: 4, end: 4, active: true }],
      ),
    ).toBe(true);
    expect(
      acceptCompactionFoldRange(
        { start: 3, end: 1, messageCount: 5, prevMaxId: 0, nextId: 1, ownerOk: true, pairingSafe: true },
        [],
      ),
    ).toBe(false);
    expect(
      acceptCompactionFoldRange(
        { start: 0, end: 5, messageCount: 5, prevMaxId: 0, nextId: 1, ownerOk: true, pairingSafe: true },
        [],
      ),
    ).toBe(false);
    expect(
      acceptCompactionFoldRange(
        { start: 0, end: 1, messageCount: 5, prevMaxId: 2, nextId: 2, ownerOk: true, pairingSafe: true },
        [],
      ),
    ).toBe(false);
    expect(
      acceptCompactionFoldRange(
        { start: 0, end: 1, messageCount: 5, prevMaxId: 0, nextId: 1, ownerOk: true, pairingSafe: false },
        [],
      ),
    ).toBe(false);
    expect(
      acceptCompactionFoldRange(
        { start: 1, end: 3, messageCount: 5, prevMaxId: 0, nextId: 1, ownerOk: true, pairingSafe: true },
        [{ start: 2, end: 4, active: true }],
      ),
    ).toBe(false);

    const branch: Array<Record<string, unknown>> = [{ type: "message", message: { role: "user", content: "hi" } }];
    let activeFoldOwner: string | undefined = "owner-a@1.0.0";
    const provider = new CompactProvider(new CompactController(), {
      foldOwner: () => activeFoldOwner,
      appendEntry: (customType, data) => {
        branch.push({ type: "custom", customType, data });
      },
    });
    const ctx = {
      extensionContext: { sessionManager: { getBranch: () => branch } },
    } as never;

    const first = (await provider.invoke("fold", { start: 0, end: 1, summary: "First" }, ctx)) as {
      fold: { id: string; owner: string };
    };
    expect(first.fold.id).toBe("fold-1");
    expect(first.fold.owner).toBe("owner-a@1.0.0");

    activeFoldOwner = "owner-b@1.0.0";
    await expect(provider.invoke("fold", { restore: "fold-1" }, ctx)).rejects.toThrow(/owned by owner-a@1\.0\.0/);

    activeFoldOwner = "owner-a@1.0.0";
    await provider.invoke("fold", { clear: true }, ctx);
    const second = (await provider.invoke("fold", { start: 0, end: 1, summary: "After clear" }, ctx)) as {
      fold: { id: string };
    };
    // IDs never reset to fold-1 even after clear:true!
    expect(second.fold.id).toBe("fold-2");
    expect(readCompactionFoldLedger(branch).maxId).toBe(2);
    expect(() =>
      mutateCompactionFolds([], { start: 0, end: 1, summary: "ok" }, { messageCount: 1 }),
    ).toThrow(/exceeds message count/);
    expect(branch.some((entry) => entry.customType === COMPACTION_FOLD_ENTRY_TYPE)).toBe(true);
  });

  it("5C.6: adds settings controls and fixes CLI leading global flags + memory indexDir expansion", async () => {
    const theme = {
      fg: (_c: string, text: string) => text,
      bg: (_c: string, text: string) => text,
      bold: (text: string) => text,
    } as unknown as Theme;
    const config = normalizeFabricConfig({
      approvals: { taintEscalation: true },
      prewalk: { compactOnReturnMinTokens: 16_000 },
    });

    const approvalsItem = buildApprovalsSection({
      config,
      theme,
      persist: vi.fn(),
      options: { modelSource: { models: [], lastUsed: {} } },
    });
    const approvalsSubmenu = approvalsItem.submenu!("", () => {}) as SectionSubmenu;
    expect(approvalsSubmenu.items.find((i) => i.id === "approvals.taintEscalation")?.currentValue).toBe("true");
    expect(coerceValue("approvals.taintEscalation", "false", DEFAULT_FABRIC_CONFIG)).toBe(false);
    expect(buildPartial("approvals.taintEscalation", true)).toEqual({ approvals: { taintEscalation: true } });

    const prewalkItem = buildPrewalkSection({
      config,
      theme,
      persist: vi.fn(),
      options: { modelSource: { models: [], lastUsed: {} } },
    });
    const prewalkSubmenu = prewalkItem.submenu!("", () => {}) as SectionSubmenu;
    expect(prewalkSubmenu.items.find((i) => i.id === "prewalk.compactOnReturnMinTokens")).toBeDefined();
    expect(coerceValue("prewalk.compactOnReturnMinTokens", "off", DEFAULT_FABRIC_CONFIG)).toBe(0);
    expect(coerceValue("prewalk.compactOnReturnMinTokens", "16k", DEFAULT_FABRIC_CONFIG)).toBe(16_000);

    const root = mkTempDir("pi-fabric-wave5-cli-");
    const cwd = path.join(root, "workspace");
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pi", "fabric.json"),
      JSON.stringify({ memory: { indexDir: "relative-index" } }),
      "utf8",
    );

    const stdoutChunks: string[] = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runFabricCli([`--cwd=${cwd}`, "--agent-dir", agentDir, "--json", "memory", "status"]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origStdoutWrite;
    }
    const report = JSON.parse(stdoutChunks.join("")) as { cwd: string; indexDir: string };
    expect(report.cwd).toBe(path.resolve(cwd));
    expect(report.indexDir).toBe(path.join(path.resolve(cwd), "relative-index"));
  });
});
