import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { normalizeFabricConfig } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { FabricShellJobStore } from "../src/core/shell-jobs.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { BridgeWaitBudget, bridgeWaitFloorMs, MAX_OBSERVATION_MS } from "../src/core/shell-limits.js";
import { PiToolsProvider } from "../src/providers/pi-tools-provider.js";
import { TasksProvider } from "../src/providers/tasks-provider.js";
import { ProgramStore, programsDirectory } from "../src/programs/store.js";
import { ProgramsProvider } from "../src/providers/programs-provider.js";
import { detectZeroVmPlan } from "../src/runtime/zero-vm-bypass.js";
import { rmTempSync } from "./fixtures/temp-cleanup.js";

it("tasks.wait accepts the shell notice timeout and waits through progress output (#487)", async () => {
  const jobs = new FabricShellJobStore();
  const registry = new ActionRegistry();
  registry.register(new TasksProvider(jobs));
  const service = new FabricExecutionService(registry, normalizeFabricConfig({ approvals: { read: "allow" } }));
  const context = { cwd: process.cwd(), sessionManager: { getSessionId: () => "guest-test", getSessionFile: () => undefined } } as unknown as ExtensionContext;
  try {
    const job = jobs.begin("bash", "work");
    job.spill();
    // Deliver progress after the guest subscribes, before the terminal event.
    const waitFor = jobs.waitFor.bind(jobs);
    const wait = vi.spyOn(jobs, "waitFor").mockImplementationOnce((id, options) => {
      const pending = waitFor(id, options);
      job.recordMonitorEvent({ lines: ["progress"], omitted: 0 }, true);
      void job.finish(7);
      return pending;
    });
    const code = `return await tools.call({ref: "tasks.wait", args: {id: ${JSON.stringify(job.id)}, timeoutMs: 300000}});`;
    const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "wait-probe", onPartial() {} });
    expect(result.success, JSON.stringify(result)).toBe(true);
    // The provider reads the job again after waiting. Check the original receipt too.
    await expect(wait.mock.results[0]?.value).resolves.toMatchObject({ task: { status: "failed", exitCode: 7 } });
    expect(result.value).toMatchObject({ timedOut: false, task: { status: "failed", exitCode: 7 }, output: expect.stringContaining("progress") });
  } finally { await registry.close(); await jobs.close(); }
}, 15000);

describe.each(["typescript", "python"] as const)("%s shell task integration", kernel => {
  it("starts a monitor through the sandbox, discovers its handle and stops that same job", async () => {
    const jobs = new FabricShellJobStore(); const registry = new ActionRegistry();
    registry.register(new PiToolsProvider(process.cwd(), undefined, undefined, { shellJobs: jobs, powerShellToolDefinitionFactory: undefined }));
    registry.register(new TasksProvider(jobs));
    const config = normalizeFabricConfig({ fullCodeMode: true, approvals: { read: "allow", execute: "allow" }, executor: { kernel, pythonRuntime: "monty" } });
    const service = new FabricExecutionService(registry, config);
    const context = { cwd: process.cwd(), sessionManager: { getSessionId: () => "guest-test", getSessionFile: () => undefined } } as unknown as ExtensionContext;
    try {
      const code = kernel === "typescript" ? `
const result = await pi.bash({cmd: "printf ready; sleep 8", description: "Guest watch", monitor: {delivery: "ui", timeoutMs: 10000}});
const taskId = result.details.taskId;
const tasks = await tools.call({ref: "tasks.list", args: {}});
const stopped = await tools.call({ref: "tasks.stop", args: {id: taskId}});
return {taskId, tasks, stopped};` : `
r = await pi.bash(command="printf ready; sleep 8", description="Guest watch", monitor={"delivery": "ui", "timeoutMs": 10000})
task_id = r["details"]["taskId"]
items = await tools.call(ref="tasks.list", args={})
stopped = await tools.call(ref="tasks.stop", args={"id": task_id})
return {"taskId": task_id, "tasks": items, "stopped": stopped}`;
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "task-probe", onPartial() {} });
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.value).toMatchObject({ taskId: expect.any(String), tasks: [expect.objectContaining({ description: "Guest watch", monitor: expect.objectContaining({ delivery: "ui" }), ownerId: "guest-test" })], stopped: { stopped: true } });
      expect(jobs.list()).toHaveLength(1);
      expect(jobs.live().every(job => job.abort.signal.aborted)).toBe(true);
    } finally { await registry.close(); await jobs.close(); }
  }, 15000);
});

describe("tasks.wait through the sandbox", () => {
  it.each([
    { provider: "antigravity", limit: "default", delivered: true },
    { provider: "other", limit: "default", delivered: false },
    { provider: "antigravity", limit: "short", delivered: false },
    { provider: "antigravity", limit: "hard", delivered: false },
    { provider: "antigravity", limit: "maximum", delivered: false },
    { provider: "antigravity", limit: "configured", delivered: false },
    { provider: "antigravity", limit: "direct", delivered: true },
    { provider: "antigravity", limit: "maximum-late", delivered: false },
  ])("bridge wait: $provider with $limit deadline", async ({ provider, limit, delivered }) => {
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    const config = normalizeFabricConfig({ approvals: { read: "allow" }, executor: {
      timeoutMs: 1000, maxTimeoutMs: limit === "maximum" || limit === "maximum-late" ? 1000 : 900000,
      hostCallTimeouts: limit === "configured" ? { "tasks.wait": 1000 } : {},
    } });
    const service = new FabricExecutionService(registry, config);
    const context = { cwd: process.cwd(), model: { provider }, sessionManager: { getSessionId: () => "guest-test" } } as unknown as ExtensionContext;
    const job = jobs.begin("bash", "work");
    job.spill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitFor = jobs.waitFor.bind(jobs);
    const wait = vi.spyOn(jobs, "waitFor").mockImplementationOnce((id, options) => {
      const pending = waitFor(id, options);
      job.recordMonitorEvent({ lines: ["progress"], omitted: 0 }, true);
      timer = setTimeout(() => void job.finish(7), limit === "maximum-late" ? 600 : 1500);
      return pending;
    });
    try {
      const waitMs = limit === "short" ? 50 : 3000;
      const code = limit === "direct"
        ? `return await tasks.wait({id: ${JSON.stringify(job.id)}, timeoutMs: ${waitMs}});`
        : `${limit === "maximum-late" ? "await new Promise(resolve => setTimeout(resolve, 600));\n        " : ""}const receipt = await tools.call({ref: "tasks.wait", args: {id: ${JSON.stringify(job.id)}, timeoutMs: ${waitMs}}});
        ${limit === "short" ? "await new Promise(resolve => setTimeout(resolve, 1300));" : ""}
        return receipt;`;
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "bridge-wait", onPartial() {},
        ...(limit === "hard" ? { hardTimeoutMs: 1000 } : {}),
      });
      expect(wait).toHaveBeenCalledTimes(1);
      if (delivered) {
        expect(result.success, result.error).toBe(true);
        expect(result.value).toMatchObject({ timedOut: false, task: { status: "failed", exitCode: 7 }, output: expect.stringContaining("progress") });
      } else {
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/timed out/);
        expect(job.abort.signal.aborted).toBe(false);
      }
    } finally { clearTimeout(timer); await registry.close(); await jobs.close(); }
  }, 15000);

  it("accepts a timeout above the 300000 cap and reports the cap instead of failing the program", async () => {
    const jobs = new FabricShellJobStore(); const registry = new ActionRegistry();
    registry.register(new PiToolsProvider(process.cwd(), undefined, undefined, { shellJobs: jobs, powerShellToolDefinitionFactory: undefined }));
    registry.register(new TasksProvider(jobs));
    const config = normalizeFabricConfig({ fullCodeMode: true, approvals: { read: "allow", execute: "allow" }, executor: { kernel: "typescript" } });
    const service = new FabricExecutionService(registry, config);
    const context = { cwd: process.cwd(), sessionManager: { getSessionId: () => "guest-test", getSessionFile: () => undefined } } as unknown as ExtensionContext;
    try {
      const code = `
const started = await pi.bash({cmd: "printf done", description: "Quick", background: true});
return await tools.call({ref: "tasks.wait", args: {id: started.details.taskId, timeoutMs: 600000}});`;
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "wait-cap", onPartial() {} });
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.value).toMatchObject({ timedOut: false, timeoutCappedTo: 300000, task: { status: "exited" } });
    } finally { await registry.close(); await jobs.close(); }
  }, 15000);

  it("computes bridgeWaitFloorMs bounds", () => {
    const floor = (
      ref: string,
      provider: unknown,
      requested: unknown,
      budgetMs: number,
      maxRemainingMs: number,
      currentRemainingMs = budgetMs,
    ): number | undefined => bridgeWaitFloorMs({ ref, provider, requested, budgetMs, maxRemainingMs, currentRemainingMs });
    expect(floor("tasks.get", "antigravity", 300_000, 120_000, 900_000)).toBe(undefined);
    expect(floor("tasks.wait", "other", 300_000, 120_000, 900_000)).toBe(undefined);
    expect(floor("tasks.wait", "antigravity", 0, 0, 900_000)).toBe(undefined);
    expect(floor("tasks.wait", "antigravity", -1, 0, 900_000)).toBe(undefined);
    expect(floor("tasks.wait", "antigravity", 1.5, 1, 900_000)).toBe(undefined);
    expect(floor("tasks.wait", "antigravity", undefined, 120_000, 900_000)).toBe(undefined);
    expect(floor("tasks.wait", "antigravity", 30_000, 120_000, 900_000)).toBe(undefined);
    expect(floor("tasks.wait", "antigravity", MAX_OBSERVATION_MS + 60_000, 120_000, 900_000)).toBe(MAX_OBSERVATION_MS + 5_000);
    expect(floor("tasks.wait", "antigravity", 300_000, 120_000, 180_000, 120_000)).toBe(180_000);
    expect(floor("tasks.wait", "antigravity", 300_000, 120_000, 120_000)).toBe(undefined);
  });

  it("bounds bridge waits by the remaining maxTimeoutMs headroom", () => {
    const t0 = 1_000_000;
    // A late call only gets the headroom left before maxTimeoutMs.
    const tight = new BridgeWaitBudget("antigravity", 1_000, 1_600);
    tight.observeDeadline(t0 + 1_000, t0);
    expect(tight.floorFor("tasks.wait", 3_000, t0 + 800)).toBe(800);
    expect(tight.floorFor("tasks.get", 3_000, t0 + 800)).toBe(undefined);
    // The same late call fits inside a wider headroom.
    const wide = new BridgeWaitBudget("antigravity", 1_000, 2_200);
    wide.observeDeadline(t0 + 1_000, t0);
    expect(wide.floorFor("tasks.wait", 3_000, t0 + 800)).toBe(1_400);
    // A human-wait pause holds the headroom and shifts maxTimeoutMs by paused time.
    const paused = new BridgeWaitBudget("antigravity", 1_000, 1_600);
    paused.observeDeadline(t0 + 1_000, t0);
    paused.observeDeadline(undefined, t0 + 400);
    expect(paused.floorFor("tasks.wait", 3_000, t0 + 5_400)).toBe(1_200);
    paused.observeDeadline(t0 + 5_000, t0 + 5_400);
    expect(paused.floorFor("tasks.wait", 3_000, t0 + 5_400)).toBe(1_200);
    // Once the deadline reaches maxDeadlineAt there is no headroom left to renew.
    expect(paused.floorFor("tasks.wait", 3_000, t0 + 6_600)).toBe(undefined);
    // start() anchors maxDeadlineAt, so an already-extended first deadline
    // cannot inflate the ceiling.
    const early = new BridgeWaitBudget("antigravity", 1_000, 7_000);
    early.start(t0);
    early.observeDeadline(t0 + 7_000, t0);
    expect(early.remainingMaxMs(t0 + 4_000)).toBe(3_000);
    expect(early.floorFor("tasks.wait", 3_000, t0 + 4_000)).toBe(undefined);
    // A starting budget above maxTimeoutMs still caps at maxTimeoutMs.
    const nested = new BridgeWaitBudget("antigravity", 5_000, 1_200);
    nested.start(t0);
    expect(nested.remainingMaxMs(t0)).toBe(1_200);
    expect(nested.remainingMaxMs(t0 + 200)).toBe(1_000);
  });

  it("caps a late antigravity call at the maxTimeoutMs headroom", async () => {
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    const config = normalizeFabricConfig({ approvals: { read: "allow" }, executor: { timeoutMs: 1000, maxTimeoutMs: 1600 } });
    const service = new FabricExecutionService(registry, config);
    const context = { cwd: process.cwd(), model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "guest-test" } } as unknown as ExtensionContext;
    const job = jobs.begin("bash", "work");
    job.spill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitFor = jobs.waitFor.bind(jobs);
    const wait = vi.spyOn(jobs, "waitFor").mockImplementationOnce((id, options) => {
      const pending = waitFor(id, options);
      // 800ms of guest sleep plus 1100ms of waiting passes the 1600ms ceiling.
      timer = setTimeout(() => void job.finish(7), 1100);
      return pending;
    });
    try {
      const code = `await new Promise(resolve => setTimeout(resolve, 800));
        return await tools.call({ref: "tasks.wait", args: {id: ${JSON.stringify(job.id)}, timeoutMs: 3000}});`;
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "late-wait", onPartial() {} });
      expect(wait).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/timed out/);
      expect(job.abort.signal.aborted).toBe(false);
    } finally { clearTimeout(timer); await registry.close(); await jobs.close(); }
  }, 15000);

  it("delivers a late antigravity call inside the maxTimeoutMs headroom", async () => {
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    const config = normalizeFabricConfig({ approvals: { read: "allow" }, executor: { timeoutMs: 1000, maxTimeoutMs: 2200 } });
    const service = new FabricExecutionService(registry, config);
    const context = { cwd: process.cwd(), model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "guest-test" } } as unknown as ExtensionContext;
    const job = jobs.begin("bash", "work");
    job.spill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitFor = jobs.waitFor.bind(jobs);
    const wait = vi.spyOn(jobs, "waitFor").mockImplementationOnce((id, options) => {
      const pending = waitFor(id, options);
      // 800ms of guest sleep plus 600ms of waiting stays inside the 2200ms ceiling.
      timer = setTimeout(() => void job.finish(7), 600);
      return pending;
    });
    try {
      const code = `await new Promise(resolve => setTimeout(resolve, 800));
        return await tools.call({ref: "tasks.wait", args: {id: ${JSON.stringify(job.id)}, timeoutMs: 3000}});`;
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "late-wait-ok", onPartial() {} });
      expect(wait).toHaveBeenCalledTimes(1);
      expect(result.success, result.error).toBe(true);
      expect(result.value).toMatchObject({ timedOut: false, task: { status: "failed", exitCode: 7 } });
    } finally { clearTimeout(timer); await registry.close(); await jobs.close(); }
  }, 15000);

  it.concurrent.each([true, false])("extends the deadline for each sequential tasks.wait (zeroVmBypass: %s)", async zeroVmBypass => {
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    const config = normalizeFabricConfig({ approvals: { read: "allow" }, executor: { timeoutMs: 1000, maxTimeoutMs: 15000, zeroVmBypass } });
    const service = new FabricExecutionService(registry, config);
    const context = { cwd: process.cwd(), model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "guest-test" } } as unknown as ExtensionContext;
    const first = jobs.begin("bash", "first");
    const second = jobs.begin("bash", "second");
    first.spill();
    second.spill();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const waitFor = jobs.waitFor.bind(jobs);
    let calls = 0;
    const wait = vi.spyOn(jobs, "waitFor").mockImplementation((id, options) => {
      const pending = waitFor(id, options);
      const index = calls++;
      // Each wait settles 5700ms in: chained 11400ms exceeds one 11000ms upfront
      // floor, fits inside two sequential extensions and the 15000ms ceiling.
      if (index === 0) timers.push(setTimeout(() => void first.finish(0), 5700));
      else if (index === 1) timers.push(setTimeout(() => void second.finish(7), 5700));
      return pending;
    });
    try {
      const code = zeroVmBypass
        ? `const first = await tasks.wait({id: ${JSON.stringify(first.id)}, timeoutMs: 6000});
        const second = await tasks.wait({id: ${JSON.stringify(second.id)}, timeoutMs: 6000});
        return {first, second};`
        : `const first = await tools.call({ref: "tasks.wait", args: {id: ${JSON.stringify(first.id)}, timeoutMs: 6000}});
        const second = await tools.call({ref: "tasks.wait", args: {id: ${JSON.stringify(second.id)}, timeoutMs: 6000}});
        return {first, second};`;
      if (zeroVmBypass) expect(detectZeroVmPlan(code)?.kind).toBe("seq_object");
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "sequential-wait", onPartial() {} });
      expect(wait).toHaveBeenCalledTimes(2);
      expect(result.success, result.error).toBe(true);
      expect(result.value).toMatchObject({
        first: { timedOut: false, task: { status: "exited", exitCode: 0 } },
        second: { timedOut: false, task: { status: "failed", exitCode: 7 } },
      });
    } finally { for (const timer of timers) clearTimeout(timer); await registry.close(); await jobs.close(); }
  }, 25000);

  it.concurrent.each([true, false])("enforces maxTimeoutMs across sequential waits starting immediately (zeroVmBypass: %s)", async zeroVmBypass => {
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    const config = normalizeFabricConfig({ approvals: { read: "allow" }, executor: { timeoutMs: 1000, maxTimeoutMs: 2500, zeroVmBypass } });
    const service = new FabricExecutionService(registry, config);
    const context = { cwd: process.cwd(), model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "guest-test" } } as unknown as ExtensionContext;
    const first = jobs.begin("bash", "first");
    const second = jobs.begin("bash", "second");
    first.spill();
    second.spill();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const waitFor = jobs.waitFor.bind(jobs);
    let calls = 0;
    const wait = vi.spyOn(jobs, "waitFor").mockImplementation((id, options) => {
      const pending = waitFor(id, options);
      const index = calls++;
      // The first wait settles past the 1000ms timeout; the chained total then
      // passes the 2500ms maxTimeoutMs ceiling the first wait already reached.
      if (index === 0) timers.push(setTimeout(() => void first.finish(0), 1300));
      else if (index === 1) timers.push(setTimeout(() => void second.finish(7), 1600));
      return pending;
    });
    try {
      const code = zeroVmBypass
        ? `const first = await tasks.wait({id: ${JSON.stringify(first.id)}, timeoutMs: 2000});
        const second = await tasks.wait({id: ${JSON.stringify(second.id)}, timeoutMs: 2000});
        return {first, second};`
        : `const first = await tools.call({ref: "tasks.wait", args: {id: ${JSON.stringify(first.id)}, timeoutMs: 2000}});
        const second = await tools.call({ref: "tasks.wait", args: {id: ${JSON.stringify(second.id)}, timeoutMs: 2000}});
        return {first, second};`;
      if (zeroVmBypass) expect(detectZeroVmPlan(code)?.kind).toBe("seq_object");
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "sequential-wait-ceiling", onPartial() {} });
      expect(wait).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/timed out/);
      expect(second.abort.signal.aborted).toBe(false);
    } finally { for (const timer of timers) clearTimeout(timer); await registry.close(); await jobs.close(); }
  }, 15000);

  it.each([
    { agentsTimeoutMs: 5000, maxTimeoutMs: 10000, delayMs: 1500, delivered: true },
    { agentsTimeoutMs: 1000, maxTimeoutMs: 10000, delayMs: 1500, delivered: true },
    { agentsTimeoutMs: 1000, maxTimeoutMs: 1300, delayMs: 1800, delivered: false },
  ])("honors antigravity tasks.wait inside programs.run (agents=$agentsTimeoutMs, max=$maxTimeoutMs)", async ({ agentsTimeoutMs, maxTimeoutMs, delayMs, delivered }) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-wait-prog-"));
    const store = new ProgramStore(programsDirectory(cwd));
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    let service: FabricExecutionService | undefined;
    registry.register(new ProgramsProvider(store, () => "typescript", (id) => service?.nestedProgramRunner(id)));
    service = new FabricExecutionService(registry, normalizeFabricConfig({
      approvals: { read: "allow", execute: "allow" },
      executor: { timeoutMs: 1000, maxTimeoutMs },
      agents: { timeoutMs: agentsTimeoutMs },
    }));
    const context = { cwd, model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "guest-test", getSessionFile: () => undefined } } as unknown as ExtensionContext;
    const job = jobs.begin("bash", "work");
    job.spill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitFor = jobs.waitFor.bind(jobs);
    const wait = vi.spyOn(jobs, "waitFor").mockImplementationOnce((id, options) => {
      const pending = waitFor(id, options);
      timer = setTimeout(() => void job.finish(7), delayMs);
      return pending;
    });
    try {
      await store.save({
        name: "waiter",
        code: 'return await tools.call({ ref: "tasks.wait", args: { id: input.id, timeoutMs: 3000 } });',
      }, "typescript");
      const code = `return await programs.run({ ref: "waiter", input: { id: ${JSON.stringify(job.id)} } });`;
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "programs-wait", onPartial() {} });
      expect(wait).toHaveBeenCalledTimes(1);
      if (delivered) {
        expect(result.success, result.error).toBe(true);
        expect(result.value).toMatchObject({ timedOut: false, task: { status: "failed", exitCode: 7 } });
      } else {
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/timed out/);
        expect(job.abort.signal.aborted).toBe(false);
      }
    } finally { clearTimeout(timer); await registry.close(); await jobs.close(); rmTempSync(cwd); }
  }, 15000);

  it("does not renew zeroVmBypass hostCallTimeouts past maxTimeoutMs for non-antigravity sequential waits", async () => {
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    const config = normalizeFabricConfig({
      approvals: { read: "allow" },
      executor: { timeoutMs: 1000, maxTimeoutMs: 1000, zeroVmBypass: true, hostCallTimeouts: { "tasks.wait": 1000 } },
    });
    const service = new FabricExecutionService(registry, config);
    const context = { cwd: process.cwd(), model: { provider: "other" }, sessionManager: { getSessionId: () => "guest-test" } } as unknown as ExtensionContext;
    const first = jobs.begin("bash", "first");
    const second = jobs.begin("bash", "second");
    first.spill();
    second.spill();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const waitFor = jobs.waitFor.bind(jobs);
    let calls = 0;
    const wait = vi.spyOn(jobs, "waitFor").mockImplementation((id, options) => {
      const pending = waitFor(id, options);
      const index = calls++;
      if (index === 0) timers.push(setTimeout(() => void first.finish(0), 600));
      else if (index === 1) timers.push(setTimeout(() => void second.finish(7), 600));
      return pending;
    });
    try {
      const code = `const first = await tasks.wait({id: ${JSON.stringify(first.id)}, timeoutMs: 800});
        const second = await tasks.wait({id: ${JSON.stringify(second.id)}, timeoutMs: 800});
        return {first, second};`;
      expect(detectZeroVmPlan(code)?.kind).toBe("seq_object");
      const result = await service.execute({ code, context, signal: undefined, parentToolCallId: "zvm-static-floor", onPartial() {} });
      expect(wait).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/timed out/);
      expect(second.abort.signal.aborted).toBe(false);
    } finally { for (const timer of timers) clearTimeout(timer); await registry.close(); await jobs.close(); }
  }, 15000);

  it("does not let a nested short poll renew an outer execution with a larger starting budget", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-wait-prog-"));
    const store = new ProgramStore(programsDirectory(cwd));
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    let service: FabricExecutionService | undefined;
    registry.register(new ProgramsProvider(store, () => "typescript", (id) => service?.nestedProgramRunner(id)));
    service = new FabricExecutionService(registry, normalizeFabricConfig({
      approvals: { read: "allow", execute: "allow" },
      executor: { timeoutMs: 1000, maxTimeoutMs: 15000 },
      agents: { timeoutMs: 1000 },
    }));
    const context = { cwd, model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "guest-test", getSessionFile: () => undefined } } as unknown as ExtensionContext;
    const job = jobs.begin("bash", "work");
    job.spill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitFor = jobs.waitFor.bind(jobs);
    const wait = vi.spyOn(jobs, "waitFor").mockImplementationOnce((id, options) => {
      const pending = waitFor(id, options);
      // 1600ms outer sleep plus 1300ms wait exceeds the 2500ms outer starting budget.
      timer = setTimeout(() => void job.finish(7), 1300);
      return pending;
    });
    try {
      await store.save({
        name: "short-waiter",
        code: 'return await tools.call({ ref: "tasks.wait", args: { id: input.id, timeoutMs: 1500 } });',
      }, "typescript");
      const code = `await new Promise(resolve => setTimeout(resolve, 1600));
        return await programs.run({ ref: "short-waiter", input: { id: ${JSON.stringify(job.id)} } });`;
      const result = await service.execute({
        code,
        context,
        signal: undefined,
        parentToolCallId: "nested-short-poll",
        requestedTimeoutMs: 2500,
        onPartial() {},
      });
      expect(wait).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/timed out/);
      expect(job.abort.signal.aborted).toBe(false);
    } finally { clearTimeout(timer); await registry.close(); await jobs.close(); rmTempSync(cwd); }
  }, 15000);

  it("raises the outer deadline even when a saved program was already extended by an earlier shell call", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-wait-prog-"));
    const store = new ProgramStore(programsDirectory(cwd));
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    registry.register(new PiToolsProvider(cwd, undefined, undefined, { shellJobs: jobs, powerShellToolDefinitionFactory: undefined }));
    let service: FabricExecutionService | undefined;
    registry.register(new ProgramsProvider(store, () => "typescript", (id) => service?.nestedProgramRunner(id)));
    service = new FabricExecutionService(registry, normalizeFabricConfig({
      fullCodeMode: true,
      approvals: { read: "allow", execute: "allow" },
      executor: { timeoutMs: 1000, maxTimeoutMs: 15000 },
      agents: { timeoutMs: 1000 },
    }));
    const context = { cwd, model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "guest-test", getSessionFile: () => undefined } } as unknown as ExtensionContext;
    const job = jobs.begin("bash", "work");
    job.spill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitFor = jobs.waitFor.bind(jobs);
    const wait = vi.spyOn(jobs, "waitFor").mockImplementationOnce((id, options) => {
      const pending = waitFor(id, options);
      timer = setTimeout(() => void job.finish(7), 1500);
      return pending;
    });
    try {
      await store.save({
        name: "shell-then-wait",
        code: 'await pi.bash({ cmd: "printf ok", timeout: 8 }); return await tools.call({ ref: "tasks.wait", args: { id: input.id, timeoutMs: 3000 } });',
      }, "typescript");
      const code = `return await programs.run({ ref: "shell-then-wait", input: { id: ${JSON.stringify(job.id)} } });`;
      const result = await service.execute({
        code,
        context,
        signal: undefined,
        parentToolCallId: "nested-shell-then-wait",
        onPartial() {},
      });
      expect(wait).toHaveBeenCalledTimes(1);
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.value).toMatchObject({ timedOut: false, task: { status: "failed", exitCode: 7 } });
    } finally { clearTimeout(timer); await registry.close(); await jobs.close(); rmTempSync(cwd); }
  }, 15000);

  it("does not extend a concurrent sibling saved program when another sibling runs tasks.wait", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-wait-prog-"));
    const store = new ProgramStore(programsDirectory(cwd));
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    let service: FabricExecutionService | undefined;
    registry.register(new ProgramsProvider(store, () => "typescript", (id) => service?.nestedProgramRunner(id)));
    service = new FabricExecutionService(registry, normalizeFabricConfig({
      approvals: { read: "allow", execute: "allow" },
      executor: { timeoutMs: 1000, maxTimeoutMs: 15000 },
      agents: { timeoutMs: 1000 },
    }));
    const context = { cwd, model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "guest-test", getSessionFile: () => undefined } } as unknown as ExtensionContext;
    const job = jobs.begin("bash", "work");
    job.spill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitFor = jobs.waitFor.bind(jobs);
    const wait = vi.spyOn(jobs, "waitFor").mockImplementationOnce((id, options) => {
      const pending = waitFor(id, options);
      timer = setTimeout(() => void job.finish(7), 1400);
      return pending;
    });
    try {
      await store.save({
        name: "sleeper",
        code: 'await new Promise(resolve => setTimeout(resolve, 1500)); return "slept";',
      }, "typescript");
      await store.save({
        name: "waiter",
        code: 'await new Promise(resolve => setTimeout(resolve, 200)); return await tools.call({ ref: "tasks.wait", args: { id: input.id, timeoutMs: 3000 } });',
      }, "typescript");
      const code = `const [sleeper, waiter] = await Promise.allSettled([programs.run({ ref: "sleeper" }), programs.run({ ref: "waiter", input: { id: ${JSON.stringify(job.id)} } })]); return { sleeper: sleeper.status === "fulfilled" ? { status: "fulfilled", value: sleeper.value } : { status: "rejected", reason: String(sleeper.reason) }, waiter: waiter.status === "fulfilled" ? { status: "fulfilled", value: waiter.value } : { status: "rejected", reason: String(waiter.reason) } };`;
      const result = await service.execute({
        code,
        context,
        signal: undefined,
        parentToolCallId: "nested-sibling-wait",
        onPartial() {},
      });
      expect(wait).toHaveBeenCalledTimes(1);
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.value).toMatchObject({
        sleeper: { status: "rejected", reason: expect.stringMatching(/timed out/) },
        waiter: { status: "fulfilled", value: expect.objectContaining({ timedOut: false, task: expect.objectContaining({ status: "failed", exitCode: 7 }) }) },
      });
    } finally { clearTimeout(timer); await registry.close(); await jobs.close(); rmTempSync(cwd); }
  }, 15000);

  it("disables nested deadline AsyncLocalStorage on exit and skips it outside antigravity bridge waits", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-als-prog-"));
    const store = new ProgramStore(programsDirectory(cwd));
    const jobs = new FabricShellJobStore();
    const registry = new ActionRegistry();
    registry.register(new TasksProvider(jobs));
    let service: FabricExecutionService | undefined;
    registry.register(new ProgramsProvider(store, () => "typescript", (id) => service?.nestedProgramRunner(id)));
    service = new FabricExecutionService(registry, normalizeFabricConfig({
      approvals: { read: "allow", execute: "allow" },
      executor: { timeoutMs: 1000, maxTimeoutMs: 15000 },
      agents: { timeoutMs: 1000 },
    }));
    const execution = service;
    const runSpy = vi.spyOn(AsyncLocalStorage.prototype, "run");
    const disableSpy = vi.spyOn(AsyncLocalStorage.prototype, "disable");
    const contextFor = (provider: string) => ({
      cwd,
      model: { provider },
      sessionManager: { getSessionId: () => "guest-test", getSessionFile: () => undefined },
    }) as unknown as ExtensionContext;
    try {
      await store.save({
        name: "ok-nested",
        code: 'await tools.call({ ref: "tasks.list", args: {} }); return "ok";',
      }, "typescript");
      await store.save({
        name: "err-nested",
        code: 'await tools.call({ ref: "tasks.list", args: {} }); throw new Error("boom");',
      }, "typescript");
      const executeNested = (provider: string, ref: string, hardTimeoutMs?: number) => execution.execute({
        code: `return await programs.run({ ref: ${JSON.stringify(ref)} });`,
        context: contextFor(provider),
        signal: undefined,
        parentToolCallId: `als-${provider}-${ref}-${hardTimeoutMs ?? "none"}`,
        ...(hardTimeoutMs !== undefined ? { hardTimeoutMs } : {}),
        onPartial() {},
      });

      const other = await executeNested("other", "ok-nested");
      expect(other.success, JSON.stringify(other)).toBe(true);
      expect(runSpy).toHaveBeenCalledTimes(0);
      expect(disableSpy).toHaveBeenCalledTimes(0);

      const capped = await executeNested("antigravity", "ok-nested", 5000);
      expect(capped.success, JSON.stringify(capped)).toBe(true);
      expect(runSpy).toHaveBeenCalledTimes(0);
      expect(disableSpy).toHaveBeenCalledTimes(0);

      const bridged = await executeNested("antigravity", "ok-nested");
      expect(bridged.success, JSON.stringify(bridged)).toBe(true);
      expect(runSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(disableSpy).toHaveBeenCalledTimes(1);

      runSpy.mockClear();
      disableSpy.mockClear();
      const failed = await executeNested("antigravity", "err-nested");
      expect(failed.success).toBe(false);
      expect(runSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(disableSpy).toHaveBeenCalledTimes(1);
    } finally {
      runSpy.mockRestore();
      disableSpy.mockRestore();
      await registry.close();
      await jobs.close();
      rmTempSync(cwd);
    }
  }, 15000);
});

