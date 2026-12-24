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
