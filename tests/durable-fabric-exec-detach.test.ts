import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { normalizeFabricConfig } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { FabricProgramTasks } from "../src/core/program-tasks.js";
import { FabricShellJobStore } from "../src/core/shell-jobs.js";
import { DurableAgent } from "../src/durable/agent.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { createFabricExecTool } from "../src/fabric-exec-tool.js";
import type { FabricState } from "../src/fabric-state.js";
import { defaultCodePreviewSettings } from "../src/ui/code-preview.js";

function gate() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { ready, open };
}

it.each(["foreground", "background", "manual", "journal"])("delivers one durable fabric_exec effect: %s", async mode => {
  const cwd = mkdtempSync(join(tmpdir(), "fabric-detach-"));
  const journal = join(cwd, "journal");
  const registry = new ActionRegistry();
  const effects: string[] = [];
  const write = { name: "write", description: "test", risk: "write" as const, inputSchema: { type: "object", properties: {} } };
  registry.register({
    name: "demo", description: "test",
    async list() { return [write]; },
    async describe(name) { return name === "write" ? write : undefined; },
    async invoke(name) { effects.push(name); return "delivered"; },
  });
  const config = normalizeFabricConfig({});
  const service = new FabricExecutionService(registry, config);
  const entered = gate(), release = gate();
  const programTasks = new FabricProgramTasks();
  const shellJobs = new FabricShellJobStore();
  const finished = new Promise<string | undefined>(resolve => {
    shellJobs.subscribe(event => { if (event.type === "finished") resolve(event.output); });
  });
  const state = {
    bootstrapped: true, initialized: true, config, programTasks, shellJobs,
    ensure: async () => {}, claimHandoff: async () => undefined,
    prewalk: { planRequired: () => false, status: () => ({ state: "idle" }) },
    execution: { async execute(request: Parameters<FabricExecutionService["execute"]>[0]) {
      entered.open();
      await release.ready;
      return service.execute(request);
    } },
  } as unknown as FabricState;
  const tool = createFabricExecTool(state, defaultCodePreviewSettings(), new Map(), value => value);
  const context = { cwd, hasUI: false, sessionManager: { getEntries: () => [], getSessionId: () => "test", getSessionName: () => "test" } };
  let receipt = "";
  const program: AgentTool = {
    name: "fabric_exec", label: "fabric_exec", description: "test", parameters: Type.Object({}),
    async execute(id, _args, signal) {
      const result = await tool.execute!(id, {
        code: 'const result = await tools.call({ ref: "demo.write", args: {} }); return result;',
        background: mode === "background" || mode === "journal",
      } as never, signal, () => {}, context as never);
      receipt = result.content.map(c => c.type === "text" ? c.text : "").join("");
      return result;
    },
  };
  const faux = fauxProvider({ tokensPerSecond: Infinity });
  const models = createModels();
  models.setProvider(faux.provider);
  const agent = new DurableAgent({
    models, storage: new MemoryStorage(), runId: "detach", streamFn: models.streamSimple.bind(models),
    initialState: { model: faux.getModel(), tools: [program], systemPrompt: "Test" },
    ...(mode === "journal" ? { fabricJournalDirectory: journal } : {}),
  });
  faux.setResponses([fauxAssistantMessage(fauxToolCall("fabric_exec", {}, { id: "program" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  try {
    const prompt = agent.prompt("go");
    await entered.ready;
    if (mode === "foreground") release.open();
    if (mode === "manual") expect(programTasks.detachWaiting()).toBe(1);
    await prompt;
    if (mode !== "foreground") {
      expect(effects).toEqual([]);
      expect(shellJobs.list()).toHaveLength(1);
      release.open();
      expect(await finished).toContain("delivered");
      expect(shellJobs.list()[0]?.exitCode).toBe(0);
    } else {
      expect(receipt).toContain("delivered");
    }
    expect(effects).toEqual(["write"]);
    expect(existsSync(journal) ? readdirSync(journal) : []).toEqual([]);
  } finally {
    release.open();
    await agent.close();
    await shellJobs.close();
    await registry.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each(["commit", "crash"] as const)("holds detached fence effects until the terminal commit lands: %s", async outcome => {
  const cwd = mkdtempSync(join(tmpdir(), "fabric-detach-race-"));
  const registry = new ActionRegistry();
  const effects: string[] = [];
  const describeEntered = gate(), describeRelease = gate();
  const write = { name: "write", description: "test", risk: "write" as const, inputSchema: { type: "object", properties: {} } };
  let blockDescribe = true;
  registry.register({
    name: "demo", description: "test",
    async list() { return [write]; },
    async describe(name) {
      if (name === "write" && blockDescribe) {
        blockDescribe = false;
        describeEntered.open();
        await describeRelease.ready;
      }
      return name === "write" ? write : undefined;
    },
    async invoke(name) { effects.push(name); return "delivered"; },
  });
  const config = normalizeFabricConfig({});
  const service = new FabricExecutionService(registry, config);
  const programTasks = new FabricProgramTasks();
  const shellJobs = new FabricShellJobStore();
  const finished = new Promise<string | undefined>(resolve => {
    shellJobs.subscribe(event => { if (event.type === "finished") resolve(event.output); });
  });
  const state = {
    bootstrapped: true, initialized: true, config, programTasks, shellJobs,
    ensure: async () => {}, claimHandoff: async () => undefined,
    prewalk: { planRequired: () => false, status: () => ({ state: "idle" }) },
    execution: service,
  } as unknown as FabricState;
  const tool = createFabricExecTool(state, defaultCodePreviewSettings(), new Map(), value => value);
  const context = { cwd, hasUI: false, sessionManager: { getEntries: () => [], getSessionId: () => "test", getSessionName: () => "test" } };
  const makeProgram = (): AgentTool => ({
    name: "fabric_exec", label: "fabric_exec", description: "test", parameters: Type.Object({}),
    async execute(id, _args, signal) {
      return await tool.execute!(id, {
        code: 'await tools.describe({ ref: "demo.write" }); return await tools.call({ ref: "demo.write", args: {} });',
      } as never, signal, () => {}, context as never);
    },
  });

  const baseStorage = new MemoryStorage();
  const terminalEntered = gate();
  let resolveCommit!: (decision: "commit" | "fail") => void;
  const commitDecision = new Promise<"commit" | "fail">(resolve => { resolveCommit = resolve; });
  let interceptTerminal = true;
  const wrappedStorage = new Proxy(baseStorage, {
    get(target, prop, receiver) {
      if (prop === "commit") {
        return async (batches: Parameters<MemoryStorage["commit"]>[0], receive: Parameters<MemoryStorage["commit"]>[1], ctx: Parameters<MemoryStorage["commit"]>[2]) => {
          if (interceptTerminal && JSON.stringify(batches).includes('"tool_execution_end"')) {
            interceptTerminal = false;
            terminalEntered.open();
            const decision = await commitDecision;
            if (decision === "fail") throw new Error("simulated crash before terminal commit");
          }
          return target.commit(batches, receive, ctx);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const faux1 = fauxProvider({ tokensPerSecond: Infinity });
  const models1 = createModels();
  models1.setProvider(faux1.provider);
  const agent1 = new DurableAgent({
    models: models1, storage: wrappedStorage, runId: "detach-race", streamFn: models1.streamSimple.bind(models1),
    initialState: { model: faux1.getModel(), tools: [makeProgram()], systemPrompt: "Test" },
  });
  faux1.setResponses([fauxAssistantMessage(fauxToolCall("fabric_exec", {}, { id: "program" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);

  let agent2: DurableAgent | undefined;
  try {
    const prompt1 = agent1.prompt("go");
    void prompt1.catch(() => {});
    await describeEntered.ready;
    expect(programTasks.detachWaiting()).toBe(1);
    await terminalEntered.ready;

    // Release the detached guest while the terminal tool_execution_end commit is still in flight.
    describeRelease.open();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(effects).toEqual([]);

    if (outcome === "commit") {
      resolveCommit("commit");
      await prompt1;
      expect(await finished).toContain("delivered");
      expect(shellJobs.list()[0]?.exitCode).toBe(0);
      expect(effects).toEqual(["write"]);
    } else {
      // Simulate process crash before the terminal commit lands; recovery must execute demo.write once, not twice.
      const closing = agent1.close().catch(() => {});
      resolveCommit("fail");
      await Promise.all([closing, prompt1.catch(() => {})]);
      await finished;
      expect(shellJobs.list()[0]?.exitCode).not.toBe(0);
      expect(effects).toEqual([]);

      const faux2 = fauxProvider({ tokensPerSecond: Infinity });
      const models2 = createModels();
      models2.setProvider(faux2.provider);
      agent2 = new DurableAgent({
        models: models2, storage: baseStorage, runId: "detach-race", streamFn: models2.streamSimple.bind(models2),
        initialState: { model: faux2.getModel(), tools: [makeProgram()], systemPrompt: "Test" },
      });
      faux2.setResponses([fauxAssistantMessage("recovered")]);
      await agent2.prompt("go");
      expect(effects).toEqual(["write"]);
    }
  } finally {
    describeRelease.open();
    resolveCommit("fail");
    await agent1.close().catch(() => {});
    await agent2?.close().catch(() => {});
    await shellJobs.close();
    await registry.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
