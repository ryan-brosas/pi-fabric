import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  DaemonFactoryEngine,
  DaemonFactoryStore,
  FabricDaemonClient,
  FabricDaemonServer,
  nextCronAt,
  validateCron,
} from "../src/daemon.js";
import { DaemonIndexDb } from "../src/daemon/index-db.js";
import { DAEMON_STATE_SCHEMA_VERSION } from "../src/daemon/protocol.js";
import { DaemonShard } from "../src/daemon/shard.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MeshStore } from "../src/mesh/store.js";
import { FABRIC_DECISION_REQUEST_EVENT } from "../src/protocol.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createOfflineModels(
  handler: (context: { messages: Array<{ role?: string; content?: unknown }> }) => ReturnType<typeof fauxAssistantMessage>,
) {
  const models = createModels();
  const faux = fauxProvider({
    provider: "offline",
    models: [{ id: "fast", reasoning: true, input: ["text"] }],
    tokensPerSecond: 100_000,
  });
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 120 }, () => handler));
  return {
    models,
    listModels: () => [
      {
        provider: "offline",
        id: "fast",
        name: "Offline Fast",
        key: "offline/fast",
        reasoning: true,
        contextWindow: 128_000,
        maxTokens: 8_192,
        input: ["text"],
      },
    ],
    defaultModel: () => ({ provider: "offline", modelId: "fast" }),
  };
}

function lastMessageText(messages: Array<{ role?: string; content?: unknown }>): string {
  const last = messages.at(-1);
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
      .map((b) => b.text)
      .join("");
  }
  return "";
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for factory condition`);
}

async function startFactoryDaemon(
  offline: ReturnType<typeof createOfflineModels>,
  overrides: Partial<Parameters<typeof FabricDaemonServer.start>[0]> = {},
) {
  const root = makeTempDir("pf-factory-daemon-");
  const agentDir = overrides.agentDir ?? path.join(root, "agent");
  const runtimeDir = overrides.runtimeDir ?? path.join(root, "run");
  const stateDir = overrides.stateDir ?? path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
  const buildHash = overrides.buildHash ?? "testfactory01";
  const server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash,
    maxShards: 2,
    idleExitMs: 0,
    inProcessShards: true,
    models: offline.models,
    listModels: offline.listModels,
    defaultModel: offline.defaultModel,
    ...overrides,
  });
  cleanups.push(() => server.close());
  const client = await FabricDaemonClient.connectExisting({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash,
  });
  expect(client).toBeDefined();
  cleanups.push(() => client!.close());
  return { root, agentDir, runtimeDir, stateDir, server, client: client! };
}

describe("Cron parser and nextCronAt", () => {
  it("parses standard expressions, macros, steps, lists, and Vixie DOM/DOW OR semantics", () => {
    for (const expr of ["@hourly", "@daily", "@weekly", "@monthly", "@yearly", "@annually", "*/15 9-17 * * 1-5", "0 0 1,15 * 0,7"]) {
      expect(() => validateCron(expr)).not.toThrow();
    }

    const base = new Date(2026, 0, 15, 10, 7, 30).getTime(); // Jan 15, 2026 10:07:30 local
    const nextStep = new Date(nextCronAt("*/15 * * * *", base));
    expect(nextStep.getHours()).toBe(10);
    expect(nextStep.getMinutes()).toBe(15);

    // Sunday can be specified as 0 or 7
    const nextSun0 = nextCronAt("0 12 * * 0", base);
    const nextSun7 = nextCronAt("0 12 * * 7", base);
    expect(nextSun0).toBe(nextSun7);
    expect(new Date(nextSun0).getDay()).toBe(0);

    // Vixie semantics: when both DOM (1) and DOW (1 = Monday) are restricted, either matches.
    const nextEither = new Date(nextCronAt("0 8 1 * 1", new Date(2026, 0, 15, 0, 0, 0).getTime()));
    expect(nextEither.getDate() === 1 || nextEither.getDay() === 1).toBe(true);

    // Leap day search across years
    const afterFeb2025 = new Date(2025, 2, 1, 0, 0, 0).getTime();
    const leap = new Date(nextCronAt("0 0 29 2 *", afterFeb2025));
    expect(leap.getFullYear()).toBe(2028);
    expect(leap.getMonth()).toBe(1);
    expect(leap.getDate()).toBe(29);
  });

  it("rejects malformed or calendar-impossible cron expressions", () => {
    expect(() => validateCron("* * *")).toThrow(/expected 5 fields/);
    expect(() => validateCron("60 * * * *")).toThrow(/Out-of-bounds/);
    expect(() => validateCron("*/0 * * * *")).toThrow(/step/);
    expect(() => validateCron("0 0 31 2 *")).toThrow(/Impossible cron calendar date/);
  });
});

describe("DaemonFactoryStore", () => {
  it("enforces idempotency, pool serialization, verified retry/dead-letter transitions, recovery, schedules, actors, and pruning", async () => {
    const dir = makeTempDir("pf-factory-store-");
    const dbPath = path.join(dir, "factory.sqlite");
    const store = await DaemonFactoryStore.open(dbPath);
    cleanups.push(() => store.close());

    const now = 1_700_000_000_000;
    const j1 = store.enqueueJob({ prompt: "job one", idempotencyKey: "k1", maxAttempts: 2, cwd: dir }, now);
    const j1Dup = store.enqueueJob({ prompt: "job one again", idempotencyKey: "k1", maxAttempts: 2, cwd: dir }, now);
    expect(j1Dup.id).toBe(j1.id);

    const a1 = store.enqueueJob({ kind: "actor_turn", actorId: "act-1", message: "m1", cwd: dir }, now + 1);
    const a2 = store.enqueueJob({ kind: "actor_turn", actorId: "act-1", message: "m2", cwd: dir }, now + 2);
    expect(a1.pool).toBe("actor:act-1");
    expect(a2.pool).toBe("actor:act-1");

    // Same non-default actor pool serializes: only 1 of a1/a2 may be claimed together with j1.
    const claimed = store.claimNextDueJobs(4, now + 5);
    expect(claimed.map((j) => j.id)).toEqual([j1.id, a1.id]);

    // Fail j1 twice -> RetryWait -> RequeueDue -> Claim -> Start -> DeadLetter.
    expect(store.markJobRunning(j1.id, "conv-j1", now + 6)?.status).toBe("Running");
    const retryWait = store.failJob(j1.id, "boom-1", () => 500, now + 10);
    expect(retryWait?.status).toBe("RetryWait");
    expect(retryWait?.attempts).toBe(1);
    expect(retryWait?.nextRunAt).toBe(now + 510);

    expect(store.requeueDueRetries(now + 400)).toHaveLength(0);
    expect(store.requeueDueRetries(now + 600).map((j) => j.id)).toEqual([j1.id]);
    const reclaimed = store.claimNextDueJobs(4, now + 600, new Set(["actor:act-1"]));
    expect(reclaimed.some((j) => j.id === j1.id)).toBe(true);
    store.markJobRunning(j1.id, "conv-j1", now + 601);
    const dead = store.failJob(j1.id, "boom-2", () => 500, now + 610);
    expect(dead?.status).toBe("DeadLetter");
    expect(dead?.attempts).toBe(2);

    // Manual retry resets DeadLetter -> Queued with attempts=0.
    const retried = store.retryJob(j1.id, now + 700);
    expect(retried.status).toBe("Queued");
    expect(retried.attempts).toBe(0);

    // Crash recovery transitions in-flight Claimed/Running jobs to RetryWait or DeadLetter.
    store.markJobRunning(a1.id, "conv-a1", now + 800);
    const rec = store.recoverInflightJobs(now + 900);
    expect(rec).toEqual({ requeued: 1, deadLettered: 0 });
    expect(store.getJob(a1.id)?.status).toBe("RetryWait");

    // Cancel a queued job via verified step.
    const cancelled = store.cancelJob(a2.id, now + 950);
    expect(cancelled.status).toBe("Cancelled");

    // Schedules: once (disables on claim), interval, cron.
    const onceSched = store.upsertSchedule({ name: "once-job", kind: "once", runAt: now + 1_000, payload: { prompt: "once" }, cwd: dir }, now);
    const intSched = store.upsertSchedule({ name: "int-job", kind: "interval", intervalMs: 500, payload: { prompt: "tick" }, cwd: dir }, now);
    const cronSched = store.upsertSchedule({ name: "cron-job", kind: "cron", cronExpr: "*/5 * * * *", payload: { prompt: "cron" }, cwd: dir }, now);
    expect(cronSched.nextRunAt).toBeGreaterThan(now);

    const due = store.claimDueSchedules(now + 1_200);
    expect(due.map((d) => d.schedule.id).sort()).toEqual([intSched.id, onceSched.id].sort());
    expect(store.getSchedule(onceSched.id)?.enabled).toBe(false);
    expect(store.getSchedule(intSched.id)?.enabled).toBe(true);

    // Actor CRUD + pin counting.
    const actor = store.upsertActor({
      name: "watcher",
      cwd: dir,
      definition: { instructions: "Watch build.", topics: ["build.*"] },
    }, now);
    expect(store.getActor("watcher", dir)?.id).toBe(actor.id);
    expect(store.listActors(dir)).toHaveLength(1);
    // Pins: active jobs (j1 Queued + a1 RetryWait) + enabled schedules (intSched + cronSched) + enabled actors (watcher) = 5.
    expect(store.countFactoryPins()).toBe(5);

    // Prune terminal jobs older than cutoff.
    expect(store.pruneTerminalJobs(100, true, now + 2_000)).toBe(1);
    expect(store.pruneTerminalJobs(100, false, now + 2_000)).toBe(1);
    expect(store.getJob(a2.id)).toBeUndefined();
  });
});

describe("FabricDaemonServer + FabricDaemonClient factory integration", () => {
  it("runs prompt jobs, retries to DeadLetter, triggers schedules, drives durable actors on mesh events, and honors idle pins across restart", async () => {
    let failCount = 0;
    const offline = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("FORCE_FAIL")) {
        failCount++;
        throw new Error(`simulated failure #${failCount}`);
      }
      return fauxAssistantMessage(`factory-ok:${prompt}`);
    });

    const root = makeTempDir("pf-factory-int-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const workDir = path.join(root, "work");
    const meshRoot = path.join(workDir, ".pi", "fabric", "mesh");
    fs.mkdirSync(meshRoot, { recursive: true });

    const { server, client } = await startFactoryDaemon(offline, {
      agentDir,
      runtimeDir,
      stateDir,
      idleExitMs: 350,
    });
    expect(server.paths.stateDir).toBe(stateDir);

    // 1. Prompt job completes.
    const job = await client.factoryEnqueueJob({ prompt: "hello-factory", cwd: workDir });
    const done = await waitFor(async () => {
      const current = await client.factoryGetJob(job.id);
      return current?.status === "Completed" ? current : undefined;
    });
    expect((done.result as { text: string }).text).toBe("factory-ok:hello-factory");

    // 2. Retry exhaustion -> DeadLetter, then retryJob / cancelJob.
    const badJob = await client.factoryEnqueueJob({ prompt: "FORCE_FAIL", maxAttempts: 2, cwd: workDir });
    const deadJob = await waitFor(async () => {
      const current = await client.factoryGetJob(badJob.id);
      return current?.status === "DeadLetter" ? current : undefined;
    }, 10_000);
    expect(deadJob.attempts).toBe(2);
    expect(deadJob.error).toContain("simulated failure");

    // 3. Interval schedule triggers a background job automatically.
    const sched = await client.factoryUpsertSchedule({
      name: "heartbeat",
      kind: "interval",
      intervalMs: 120,
      payload: { prompt: "scheduled-ping" },
      cwd: workDir,
    });
    const schedJob = await waitFor(async () => {
      const { jobs } = await client.factoryListJobs({ kind: "prompt", limit: 50 });
      return jobs.find((j) => j.idempotencyKey?.startsWith(`sched:${sched.id}:`) && j.status === "Completed");
    }, 10_000);
    expect((schedJob.result as { text: string }).text).toBe("factory-ok:scheduled-ping");
    expect(await client.factoryDeleteSchedule(sched.id)).toEqual({ deleted: true });

    // 4. Durable factory actor: ask, tell, and mesh topic wakeup.
    const actor = await client.factoryUpsertActor({
      name: "triage",
      cwd: workDir,
      meshRoot,
      definition: {
        instructions: "Respond concisely.",
        topics: ["ci.*"],
        timeoutMs: 10_000,
      },
    });
    const askRes = await client.factoryAskActor(actor.id, "check status", { pr: 42 }, 10_000, workDir);
    expect((askRes.result as { text: string }).text).toContain("check status");

    const tellRes = await client.factoryTellActor(actor.name, "queued ping", undefined, workDir);
    await waitFor(async () => {
      const j = await client.factoryGetJob(tellRes.job.id);
      return j?.status === "Completed" ? j : undefined;
    });

    // Publish mesh event -> actor turns on ci.failed.
    const mesh = new MeshStore(meshRoot, 256 * 1024, 1_000);
    const ev = await mesh.publish({
      topic: "ci.failed",
      from: { id: "human:test", name: "tester", kind: "main" },
      text: "build failed on linux",
    });
    const meshJob = await waitFor(async () => {
      const { jobs } = await client.factoryListJobs({ kind: "actor_turn", limit: 50 });
      return jobs.find((j) => j.idempotencyKey === `mesh:${actor.id}:${ev.sequence}` && j.status === "Completed");
    }, 10_000);
    expect((meshJob.result as { text: string }).text).toContain("build failed on linux");

    // 5. Verified idle pin invariant: factoryPins > 0 keeps daemon alive past idleExitMs (350ms).
    const snapBefore = await client.status();
    expect(snapBefore.factory?.pins).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 700));
    const snapStillAlive = await client.status();
    expect(snapStillAlive.pid).toBe(process.pid);

    // 6. Restart daemon on same stateDir: actor persists and mesh event idempotency prevents duplicate turn.
    client.close();
    await server.close();
    const restarted = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testfactory01",
      maxShards: 2,
      idleExitMs: 300,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => restarted.close());
    const client2 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testfactory01",
    });
    cleanups.push(() => client2!.close());

    const persistedActor = await client2!.factoryGetActor("triage", workDir);
    expect(persistedActor?.id).toBe(actor.id);
    const { jobs: allJobsAfterRestart } = await client2!.factoryListJobs({ kind: "actor_turn", limit: 50 });
    expect(allJobsAfterRestart.filter((j) => j.idempotencyKey === `mesh:${actor.id}:${ev.sequence}`)).toHaveLength(1);

    // Deleting the actor tombstones its conversation and releases the final factory pin -> daemon exits on idle.
    expect(await client2!.factoryDeleteActor(actor.id, workDir)).toEqual({ deleted: true });
    await expect(client2!.getConversation(`actor:${actor.id}`)).rejects.toThrow(/Unknown daemon conversation/);
    client2!.close();

    // Daemon should exit cleanly once idleExitMs elapses with 0 pins and 0 clients.
    // Observe owner.json removal passively so we never reconnect and reset the idle timer.
    await waitFor(() => (!fs.existsSync(restarted.paths.ownerPath) ? true : undefined), 5_000);
    const afterIdleClient = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testfactory01",
    });
    expect(afterIdleClient).toBeUndefined();
  });

  it("enforces maxAgentDepth, maxConcurrentAgents, and budgetUsd on nested spawnAgent and supports daemon.gc + shard factory provider", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("nested-ok"));
    const root = makeTempDir("pf-factory-gov-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const parentDaemonDir = path.join(root, "fabric-daemon");
    const stateDir = path.join(parentDaemonDir, DAEMON_STATE_SCHEMA_VERSION);
    const legacyDir = path.join(parentDaemonDir, "legacy-v0");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "old.txt"), "0123456789", "utf8");
    const workDir = makeTempDir("pf-factory-gov-work-");

    // Custom test provider triggers nested spawnAgent directly to test depth/concurrency/budget guards deterministically.
    const { server, client } = await startFactoryDaemon(offline, {
      agentDir,
      runtimeDir,
      stateDir,
      maxAgentDepth: 1,
      maxConcurrentAgents: 1,
      budgetUsd: 0.001,
    });

    // Run factory provider + expanded agents provider through fabric_exec inside a shard conversation.
    const faux = fauxProvider({
      provider: "offline-exec",
      models: [{ id: "exec", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    offline.models.setProvider(faux.provider);
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `
                const fs = await factory.status();
                const enq = await agents.enqueue({ prompt: "from-fabric-exec" });
                const listed = await agents.jobs({ kind: "prompt", limit: 20 });
                return { pins: fs.pins, enqId: enq.id, hasListed: listed.some((j) => j.id === enq.id) };
              `,
            }),
          ],
          { stopReason: "toolUse" },
        ),
      (ctx) => fauxAssistantMessage(`done:${lastMessageText(ctx.messages).slice(0, 60)}`),
    ]);

    const conv = await client.createConversation({
      cwd: workDir,
      model: "offline-exec/exec",
      fullCodeMode: true,
    });
    await client.submit({ conversationId: conv.id, content: "run factory provider" });
    const settled = await client.wait(conv.id, 10_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("enqId");

    // Verify depth guard on nested child conversation creation + spawnAgent bridge via deep parent lineage.
    const deepParent = await client.createConversation({
      cwd: workDir,
      id: "deep-parent",
      kind: "agent",
      recursive: true,
      parentId: "root-0",
      rootId: "root-0",
      lineage: {
        version: 1,
        rootSessionId: "root-0",
        parentSessionId: "root-0",
        parentRunId: "root-0",
        runId: "deep-parent",
        depth: 1,
        childIndex: 0,
        worker: true,
      },
    });
    expect(deepParent.id).toBe("deep-parent");
    // Submit inside deepParent calling agents.spawn -> hits maxAgentDepth: 1 cleanly.
    const fauxDepth = fauxProvider({
      provider: "offline-depth",
      models: [{ id: "d", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    offline.models.setProvider(fauxDepth.provider);
    fauxDepth.setResponses([
      () =>
        fauxAssistantMessage(
          [fauxToolCall("fabric_exec", { code: `return await agents.spawn({ task: "too-deep" });` })],
          { stopReason: "toolUse" },
        ),
      (ctx) => fauxAssistantMessage(`spawn-err:${lastMessageText(ctx.messages)}`),
    ]);
    await client.configure({ conversationId: deepParent.id, model: "offline-depth/d" });
    await client.submit({ conversationId: deepParent.id, content: "spawn child" });
    const deepSettled = await client.wait(deepParent.id, 10_000);
    expect(deepSettled.text).toContain("Nested agent depth limit exceeded");

    // Verify daemon.gc dryRun + real cleanup with pruneLegacyDirs.
    const dryGc = await client.gc({ dryRun: true, olderThanDays: 0, pruneLegacyDirs: true });
    expect(dryGc.dryRun).toBe(true);
    expect(dryGc.prunedLegacyDirs).toEqual([legacyDir]);
    expect(dryGc.freedBytes).toBe(10);
    expect(fs.existsSync(legacyDir)).toBe(true);

    const realGc = await client.gc({ dryRun: false, olderThanDays: 0, pruneLegacyDirs: true });
    expect(realGc.dryRun).toBe(false);
    expect(realGc.prunedLegacyDirs).toEqual([legacyDir]);
    expect(fs.existsSync(legacyDir)).toBe(false);

    void server;
  });

  it("reconciles stale active rows and honors budgetUsd and maxConcurrentAgents in index queries", async () => {
    const dir = makeTempDir("pf-index-gov-");
    const db = await DaemonIndexDb.open(path.join(dir, "index.sqlite"));
    cleanups.push(() => db.close());

    const base = 1_700_000_000_000;
    const mk = (id: string, kind: "session" | "actor" | "agent", status: "running" | "waiting" | "sleeping" | "completed", cost = 0) => ({
      id,
      shardId: 0,
      durableId: id,
      kind,
      name: id,
      cwd: dir,
      rootId: "root-1",
      parentId: "root-1",
      status,
      fullCodeMode: true,
      turns: 1,
      toolCalls: 0,
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost },
      createdAt: base,
      updatedAt: base,
    });

    db.upsert(mk("sess-1", "session", "running", 0.25));
    db.upsert(mk("act-1", "actor", "waiting", 0.5));
    db.upsert(mk("ag-1", "agent", "sleeping", 0.75));
    db.upsert(mk("ag-2", "agent", "running", 0.1));
    expect(db.countActiveByRoot("root-1", "agent")).toBe(2);
    expect(db.sumCostByRoot("root-1")).toBeCloseTo(1.6, 5);

    const rec = db.reconcileStaleActive("boot recover", base + 10);
    expect(rec).toEqual({ recoveredSessions: 1, recoveredActors: 1, failedAgents: 2 });
    expect(db.get("sess-1")?.status).toBe("idle");
    expect(db.get("act-1")?.status).toBe("idle");
    expect(db.get("ag-1")?.status).toBe("failed");
    expect(db.get("ag-2")?.status).toBe("failed");
  });
});

describe("atomic schedule admission", () => {
  it.each(["job insert", "schedule update"])("retries a failed %s across restart without losing or duplicating either occurrence", async failure => {
    const dir = makeTempDir("pf-schedule-rollback-");
    const file = path.join(dir, "factory.sqlite");
    const calls: string[] = [];
    let clock = 1_700_000_000_000;
    const dueAt = clock + 100;
    const run = async (first: boolean) => {
      const store = await DaemonFactoryStore.open(file);
      const db = new DatabaseSync(file);
      const engine = new DaemonFactoryEngine({
        store, stateDir: dir, disableTimers: true, now: () => clock,
        async runPromptJob(job) { calls.push(job.idempotencyKey!); return { result: "done" }; },
        async runActorTurn() { throw new Error("unexpected actor"); },
      });
      try {
        engine.start();
        if (first) {
          for (const id of ["a", "b"]) {
            engine.upsertSchedule({ id, name: id, kind: "once", runAt: dueAt, cwd: dir, payload: { prompt: id } });
          }
          const target = failure === "job insert"
            ? "BEFORE INSERT ON factory_jobs WHEN NEW.trigger_source = 'schedule:a'"
            : "BEFORE UPDATE ON factory_schedules WHEN NEW.id = 'a'";
          db.exec(`CREATE TRIGGER fault ${target} BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
        }
        clock += 100;
        await engine.stepOnce();
        if (first) {
          db.exec("DROP TRIGGER fault");
          expect(store.getSchedule("a")).toMatchObject({ enabled: true, nextRunAt: dueAt });
          expect(store.getSchedule("a")?.lastRunAt).toBeUndefined();
          expect(store.listJobs().map(job => job.idempotencyKey)).toEqual([`sched:b:${dueAt}`]);
          expect(calls).toEqual([`sched:b:${dueAt}`]);
        } else {
          await engine.stepOnce();
          for (const id of ["a", "b"]) {
            expect(store.getSchedule(id)).toMatchObject({ enabled: false, lastRunAt: dueAt });
          }
          expect(store.listJobs().map(job => job.status)).toEqual(["Completed", "Completed"]);
          expect(calls).toEqual([`sched:b:${dueAt}`, `sched:a:${dueAt}`]);
        }
      } finally {
        await engine.stop();
        db.close();
        store.close();
      }
    };
    await run(true);
    await run(false);
    await run(false);
  });
});

describe("DaemonFactoryStore + DaemonFactoryEngine circuit breakers", () => {
  it("migrates pre-Wave-2 factory.sqlite schemas idempotently while preserving existing rows", async () => {
    const dir = makeTempDir("pf-factory-migrate-");
    const dbPath = path.join(dir, "factory.sqlite");
    const now = 1_700_000_000_000;

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE factory_jobs (
        id TEXT PRIMARY KEY,
        pool TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_run_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        conversation_id TEXT,
        result_json TEXT,
        error TEXT,
        idempotency_key TEXT,
        root_id TEXT,
        cwd TEXT NOT NULL
      );
      CREATE TABLE factory_schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        cron_expr TEXT,
        interval_ms INTEGER,
        run_at INTEGER,
        job_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        pool TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at INTEGER,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cwd TEXT NOT NULL
      );
      CREATE TABLE factory_actors (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cwd TEXT NOT NULL,
        mesh_root TEXT,
        definition_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cursor_offset INTEGER NOT NULL DEFAULT 0,
        cursor_seq INTEGER
      );
    `);
    raw
      .prepare(
        `INSERT INTO factory_jobs (id, pool, kind, payload_json, status, priority, attempts, max_attempts, next_run_at, created_at, updated_at, cwd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("job-legacy-1", "default", "prompt", JSON.stringify({ prompt: "legacy" }), "Completed", 0, 0, 3, now, now, now, dir);
    raw
      .prepare(
        `INSERT INTO factory_schedules (id, name, kind, interval_ms, job_kind, payload_json, pool, priority, max_attempts, enabled, next_run_at, created_at, updated_at, cwd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("sched-legacy-1", "legacy-sched", "interval", 5000, "prompt", JSON.stringify({ prompt: "ping" }), "default", 0, 3, 1, now + 5000, now, now, dir);
    raw
      .prepare(
        `INSERT INTO factory_actors (id, name, cwd, definition_json, status, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("actor-legacy-1", "legacy-actor", dir, JSON.stringify({ instructions: "Watch." }), "idle", 1, now, now);
    raw.close();

    const store = await DaemonFactoryStore.open(dbPath);
    cleanups.push(() => store.close());

    expect(store.getJob("job-legacy-1")?.payload).toEqual({ prompt: "legacy" });
    expect(store.getJob("job-legacy-1")?.costUsd).toBeUndefined();
    expect(store.getSchedule("sched-legacy-1")?.name).toBe("legacy-sched");
    expect(store.getActor("actor-legacy-1")?.name).toBe("legacy-actor");
    expect(store.listBreakers()).toEqual([]);
    expect(store.statusSnapshot(0, 4, now)).toMatchObject({ openBreakers: 0, rollingSpendUsd: 0 });

    const verifyRaw = new DatabaseSync(dbPath);
    const jobCols = (verifyRaw.prepare("PRAGMA table_info(factory_jobs)").all() as Array<{ name: string }>).map((r) => r.name);
    const schedCols = (verifyRaw.prepare("PRAGMA table_info(factory_schedules)").all() as Array<{ name: string }>).map((r) => r.name);
    const breakerTable = verifyRaw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_breakers'")
      .get() as { name: string } | undefined;
    const depsTable = verifyRaw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_job_deps'")
      .get() as { name: string } | undefined;
    verifyRaw.close();

    expect(jobCols).toContain("cost_usd");
    expect(jobCols).toContain("trigger_source");
    expect(jobCols).toContain("parent_job_id");
    expect(jobCols).toContain("on_dep_failure");
    expect(schedCols).toContain("limits_json");
    expect(breakerTable?.name).toBe("factory_breakers");
    expect(depsTable?.name).toBe("factory_job_deps");

    // Second open must remain idempotent.
    const store2 = await DaemonFactoryStore.open(dbPath);
    cleanups.push(() => store2.close());
    expect(store2.getJob("job-legacy-1")?.id).toBe("job-legacy-1");
  });

  it("trips consecutive-failure schedule breaker, denies during cooldown, allows ONE half-open probe, and handles probe pass/fail", async () => {
    const dir = makeTempDir("pf-factory-cb-fail-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_000_000_000;
    let mode: "fail" | "pass" | "hold" = "fail";
    let holdResolve: (() => void) | undefined;
    let runCount = 0;
    const trips: Array<{ scopeKey: string; reason: string; action: string }> = [];

    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 2,
        maxWindowSpendUsd: 0,
        maxTriggersPerWindow: 0,
        cooldownMs: 5_000,
      },
      runPromptJob: async () => {
        runCount++;
        if (mode === "hold") {
          await new Promise<void>((resolve) => {
            holdResolve = resolve;
          });
          throw new Error("probe failed");
        }
        if (mode === "fail") {
          throw new Error(`boom-${runCount}`);
        }
        return { result: { ok: true } };
      },
      runActorTurn: async () => ({ result: { ok: true } }),
      onBreakerTripped: (ev) => trips.push({ scopeKey: ev.scopeKey, reason: ev.reason, action: ev.action }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    const sched = engine.upsertSchedule({
      name: "flaky",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "check" },
      cwd: dir,
    });
    const scopeKey = `schedule:${sched.id}`;

    // Failure 1: stays closed.
    clock += 1_000;
    await engine.stepOnce();
    expect(runCount).toBe(1);
    expect(engine.listBreakers().find((b) => b.scopeKey === scopeKey)?.state).toBe("closed");

    // Failure 2: trips open for 5_000ms.
    clock += 1_000;
    await engine.stepOnce();
    expect(runCount).toBe(2);
    const openBreaker = engine.listBreakers().find((b) => b.scopeKey === scopeKey);
    expect(openBreaker?.state).toBe("open");
    expect(openBreaker?.consecutiveFailures).toBe(2);
    expect(openBreaker?.tripCount).toBe(1);
    expect(openBreaker?.openUntil).toBe(clock + 5_000);
    expect(trips.some((t) => t.scopeKey === scopeKey && t.action === "TripFailureLimit")).toBe(true);
    expect(engine.status().openBreakers).toBe(2); // global + schedule

    // During cooldown: schedule ticks do not enqueue or run jobs.
    clock += 2_000;
    await engine.stepOnce();
    expect(runCount).toBe(2);
    expect(engine.listJobs()).toHaveLength(2);

    // After cooldown: only ONE half-open probe is admitted while probe is in flight.
    clock += 3_500;
    mode = "hold";
    const probeStep = engine.stepOnce();
    await waitFor(() => (holdResolve ? true : undefined));
    expect(runCount).toBe(3);
    expect(engine.listBreakers().find((b) => b.scopeKey === scopeKey)?.state).toBe("half_open");

    // Concurrent tick during in-flight probe must deny a second probe.
    clock += 1_000;
    await engine.stepOnce();
    expect(runCount).toBe(3);

    // Probe fails -> immediately re-opens breaker.
    holdResolve!();
    holdResolve = undefined;
    await probeStep;
    const reopened = engine.listBreakers().find((b) => b.scopeKey === scopeKey);
    expect(reopened?.state).toBe("open");
    expect(reopened?.tripCount).toBe(2);
    expect(reopened?.trippedReason).toBe("Half-open probe failed");

    // After second cooldown, healthy probe succeeds -> breaker closes and resets failures.
    clock += 5_500;
    mode = "pass";
    await engine.stepOnce();
    expect(runCount).toBe(4);
    const closed = engine.listBreakers().find((b) => b.scopeKey === scopeKey);
    expect(closed?.state).toBe("closed");
    expect(closed?.consecutiveFailures).toBe(0);
    expect(closed?.trippedReason).toBeUndefined();
    expect(engine.status().openBreakers).toBe(0);
  });

  it("blocks schedules and mesh triggers on rolling spend (including failed verify/retry costs) and recovers on window expiry or reset", async () => {
    const dir = makeTempDir("pf-factory-cb-spend-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_000_000_000;
    let shouldFail = true;
    let nextCost = 0.6;
    let runCount = 0;

    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 0,
        maxWindowSpendUsd: 1.0,
        spendWindowMs: 10_000,
        maxTriggersPerWindow: 0,
        cooldownMs: 2_000,
      },
      runPromptJob: async () => {
        runCount++;
        if (shouldFail) {
          const err = new Error("verify failed") as Error & { costUsd?: number };
          err.costUsd = nextCost;
          throw err;
        }
        return { result: { ok: true }, costUsd: nextCost };
      },
      runActorTurn: async () => ({ result: { ok: true }, costUsd: 0.1 }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    const sched = engine.upsertSchedule({
      name: "expensive-sched",
      kind: "interval",
      intervalMs: 5_000,
      maxAttempts: 2,
      payload: { prompt: "work" },
      cwd: dir,
    });
    const actor = engine.upsertActor({
      name: "mesh-worker",
      cwd: dir,
      definition: { instructions: "Handle event.", topics: ["repo.*"] },
    });

    // Attempt 1 fails with RetryWait and $0.60 spend (still under $1.00).
    clock += 5_000;
    await engine.stepOnce();
    expect(runCount).toBe(1);
    expect(engine.status().rollingSpendUsd).toBeCloseTo(0.6, 5);
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("closed");

    // Attempt 2 fails with DeadLetter and $0.50 spend -> total $1.10 >= $1.00 -> trips spend breaker.
    clock += 1_500;
    nextCost = 0.5;
    await engine.stepOnce();
    expect(runCount).toBe(2);
    const globalBreaker = engine.listBreakers().find((b) => b.scopeKey === "global");
    expect(globalBreaker?.state).toBe("open");
    expect(globalBreaker?.trippedReason).toContain("Rolling spend");

    // Subsequent schedule tick and mesh event are both blocked while spend stays in window.
    clock += 3_500;
    await engine.stepOnce();
    engine.processMeshEvent({
      id: "ev-blocked",
      sequence: 1,
      kind: "message",
      createdAt: clock,
      topic: "repo.push",
      from: { id: "user:1", name: "u", kind: "main" },
      text: "push",
    });
    expect(runCount).toBe(2);
    expect(engine.getActor(actor.id)?.cursorSeq).toBe(1);

    // After spend window expires, half-open probe succeeds and recovers.
    clock += 10_001;
    shouldFail = false;
    nextCost = 0.25;
    await engine.stepOnce();
    expect(runCount).toBe(3);
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("closed");
    expect(engine.listBreakers().find((b) => b.scopeKey === `schedule:${sched.id}`)?.state).toBe("closed");
  });

  it("wires global agents.factory config, failed verify spend, and factory.breakers.list/reset over daemon RPC", async () => {
    const root = makeTempDir("pf-factory-rpc-cb-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const workDir = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({
        configVersion: 3,
        agents: {
          factory: {
            maxConsecutiveFailures: 5,
            maxWindowSpendUsd: 0.2,
            spendWindowMs: 60_000,
            maxTriggersPerWindow: 60,
            triggerWindowMs: 60_000,
            cooldownMs: 60_000,
          },
        },
      }),
      "utf8",
    );

    const models = createModels();
    const faux = fauxProvider({
      provider: "costly",
      models: [
        {
          id: "expensive",
          reasoning: false,
          input: ["text"],
          cost: { input: 500_000, output: 500_000, cacheRead: 0, cacheWrite: 0 },
        },
      ],
      tokensPerSecond: 100_000,
    });
    const baseStreamSimple = faux.provider.streamSimple.bind(faux.provider);
    models.setProvider({
      ...faux.provider,
      streamSimple: (model, context, opts) => {
        const inner = baseStreamSimple(model, context, opts);
        const outer = createAssistantMessageEventStream();
        void (async () => {
          for await (const ev of inner) {
            if (ev.type === "done" && ev.message?.usage) {
              ev.message.usage.cost = { input: 0.15, output: 0.15, cacheRead: 0, cacheWrite: 0, total: 0.3 };
            }
            outer.push(ev);
          }
          const finalMsg = await inner.result();
          if (finalMsg?.usage) {
            finalMsg.usage.cost = { input: 0.15, output: 0.15, cacheRead: 0, cacheWrite: 0, total: 0.3 };
          }
          outer.end(finalMsg);
        })();
        return outer;
      },
    });
    faux.setResponses(Array.from({ length: 20 }, () => () => fauxAssistantMessage("done work")));

    const { client } = await startFactoryDaemon(
      {
        models,
        listModels: () => [
          {
            provider: "costly",
            id: "expensive",
            name: "Costly",
            key: "costly/expensive",
            reasoning: false,
            contextWindow: 128_000,
            maxTokens: 4_096,
            input: ["text"],
          },
        ],
        defaultModel: () => ({ provider: "costly", modelId: "expensive" }),
      },
      { agentDir, runtimeDir, stateDir, idleExitMs: 0 },
    );

    const job = await client.factoryEnqueueJob({
      prompt: "run failing verify",
      cwd: workDir,
      worktree: false,
      maxAttempts: 1,
      verify: { command: "node -e \"process.exit(1)\"", maxFixRounds: 0 },
    });
    const dead = await waitFor(async () => {
      const current = await client.factoryGetJob(job.id);
      return current?.status === "DeadLetter" ? current : undefined;
    }, 10_000);
    expect(dead.costUsd ?? 0).toBeGreaterThanOrEqual(0.2);

    const breakersBefore = await client.factoryListBreakers();
    const globalBefore = breakersBefore.find((b) => b.scopeKey === "global");
    expect(globalBefore?.state).toBe("open");
    expect(globalBefore?.windowSpendUsd ?? 0).toBeGreaterThanOrEqual(0.2);

    expect(await client.factoryResetBreaker("global")).toEqual({ reset: true });
    const breakersAfter = await client.factoryListBreakers();
    const globalAfter = breakersAfter.find((b) => b.scopeKey === "global");
    expect(globalAfter?.state).toBe("closed");
    expect(globalAfter?.windowSpendUsd).toBe(0);
  });

  it("rate-limits mesh event storms while advancing the actor cursor cleanly", async () => {
    const dir = makeTempDir("pf-factory-cb-mesh-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_000_000_000;
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 0,
        maxWindowSpendUsd: 0,
        maxTriggersPerWindow: 10,
        triggerWindowMs: 10_000,
        cooldownMs: 5_000,
      },
      runPromptJob: async () => ({ result: { ok: true } }),
      runActorTurn: async () => ({ result: { ok: true } }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    const actor = engine.upsertActor({
      name: "storm-actor",
      cwd: dir,
      definition: {
        instructions: "React.",
        topics: ["burst.*"],
        limits: { maxTriggersPerWindow: 3 },
      },
    });

    for (let seq = 1; seq <= 5; seq++) {
      engine.processMeshEvent({
        id: `ev-${seq}`,
        sequence: seq,
        kind: "message",
        createdAt: clock,
        topic: "burst.ping",
        from: { id: "sender:1", name: "sender", kind: "main" },
        text: `msg-${seq}`,
      });
    }

    expect(engine.listJobs({ kind: "actor_turn" })).toHaveLength(3);
    expect(engine.getActor(actor.id)?.cursorSeq).toBe(5);
    expect(engine.listBreakers().find((b) => b.scopeKey === `mesh:${actor.id}`)?.state).toBe("open");

    // Resetting the breakers allows new events without replaying blocked sequences 4..5.
    expect(engine.resetBreaker(`mesh:${actor.id}`)).toBe(true);
    expect(engine.resetBreaker("global")).toBe(true);

    clock += 100;
    engine.processMeshEvent({
      id: "ev-6",
      sequence: 6,
      kind: "message",
      createdAt: clock,
      topic: "burst.ping",
      from: { id: "sender:1", name: "sender", kind: "main" },
      text: "msg-6",
    });
    const jobs = engine.listJobs({ kind: "actor_turn" });
    expect(jobs).toHaveLength(4);
    expect(jobs.some((j) => j.idempotencyKey === `mesh:${actor.id}:4`)).toBe(false);
    expect(jobs.some((j) => j.idempotencyKey === `mesh:${actor.id}:6`)).toBe(true);
  });

  it("enforces strictly non-weakening per-schedule and per-actor limits against global config", async () => {
    const dir = makeTempDir("pf-factory-cb-merge-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_000_000_000;
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 3,
        maxWindowSpendUsd: 5,
        spendWindowMs: 60_000,
        maxTriggersPerWindow: 4,
        triggerWindowMs: 60_000,
        cooldownMs: 5_000,
      },
      runPromptJob: async () => {
        throw new Error("always fail");
      },
      runActorTurn: async () => ({ result: { ok: true } }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    // Weakening schedule attempts to disable failures/rate limits and shrink windows/cooldown.
    const weakSched = engine.upsertSchedule({
      name: "weak-sched",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "weak" },
      cwd: dir,
      limits: {
        maxConsecutiveFailures: 0,
        maxWindowSpendUsd: 500,
        spendWindowMs: 500,
        maxTriggersPerWindow: 0,
        triggerWindowMs: 500,
        cooldownMs: 100,
      },
    });

    // Tightening schedule lowers failure limit to 2 and extends cooldown to 10_000ms.
    const tightSched = engine.upsertSchedule({
      name: "tight-sched",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      enabled: false,
      payload: { prompt: "tight" },
      cwd: dir,
      limits: {
        maxConsecutiveFailures: 2,
        cooldownMs: 10_000,
      },
    });

    for (let i = 0; i < 3; i++) {
      clock += 1_000;
      await engine.stepOnce();
    }
    const weakBreaker = engine.listBreakers().find((b) => b.scopeKey === `schedule:${weakSched.id}`);
    expect(weakBreaker?.state).toBe("open");
    expect(weakBreaker?.consecutiveFailures).toBe(3);
    // Non-weakening: global 5_000ms cooldown wins over 100ms override.
    expect(weakBreaker?.openUntil).toBe(clock + 5_000);

    // Disable weakSched, reset global, enable tightSched -> tightSched trips at 2 with 10_000ms cooldown.
    engine.upsertSchedule({ ...weakSched, enabled: false });
    engine.resetBreaker("global");
    engine.upsertSchedule({ ...tightSched, enabled: true });

    for (let i = 0; i < 2; i++) {
      clock += 1_000;
      await engine.stepOnce();
    }
    const tightBreaker = engine.listBreakers().find((b) => b.scopeKey === `schedule:${tightSched.id}`);
    expect(tightBreaker?.state).toBe("open");
    expect(tightBreaker?.consecutiveFailures).toBe(2);
    expect(tightBreaker?.openUntil).toBe(clock + 10_000);

    // Actor tightens rate limit to 1 trigger while trying to shrink triggerWindowMs.
    engine.resetBreaker("global");
    const tightActor = engine.upsertActor({
      name: "tight-actor",
      cwd: dir,
      definition: {
        instructions: "React once.",
        topics: ["tight.*"],
        limits: { maxTriggersPerWindow: 1, triggerWindowMs: 100 },
      },
    });

    engine.processMeshEvent({
      id: "t1",
      sequence: 1,
      kind: "message",
      createdAt: clock,
      topic: "tight.one",
      from: { id: "sender:1", name: "sender", kind: "main" },
      text: "one",
    });
    clock += 500; // Past ignored 100ms window, still inside global 60_000ms window.
    engine.processMeshEvent({
      id: "t2",
      sequence: 2,
      kind: "message",
      createdAt: clock,
      topic: "tight.two",
      from: { id: "sender:1", name: "sender", kind: "main" },
      text: "two",
    });
    expect(engine.listJobs({ kind: "actor_turn" })).toHaveLength(1);
    expect(engine.listBreakers().find((b) => b.scopeKey === `mesh:${tightActor.id}`)?.state).toBe("open");
  });

  it("keeps global breaker un-wedged when scope denies, idempotency duplicates, or mesh sequence is stale", async () => {
    const dir = makeTempDir("pf-factory-cb-atomic-");
    const dbPath = path.join(dir, "factory.sqlite");
    const store = await DaemonFactoryStore.open(dbPath);
    cleanups.push(() => store.close());

    let clock = 1_700_100_000_000;
    let shouldFail = true;
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 2,
        maxWindowSpendUsd: 25,
        spendWindowMs: 60_000,
        maxTriggersPerWindow: 20,
        triggerWindowMs: 60_000,
        cooldownMs: 5_000,
      },
      runPromptJob: async () => {
        if (shouldFail) throw new Error("boom");
        return { result: { ok: true }, costUsd: 0.05 };
      },
      runActorTurn: async () => ({ result: { ok: true }, costUsd: 0.05 }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    const schedA = engine.upsertSchedule({
      name: "sched-a",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "a" },
      cwd: dir,
      limits: { maxConsecutiveFailures: 1, cooldownMs: 30_000 },
    });

    // Trigger schedA once -> fails immediately, tripping schedA for 30s; global stays closed (failures=1).
    clock += 1_000;
    await engine.stepOnce();
    expect(engine.listBreakers().find((b) => b.scopeKey === `schedule:${schedA.id}`)?.state).toBe("open");
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("closed");

    // Trip global via another failure from schedB -> both open (global cooldown 5s, schedA remaining 29s).
    const schedB = engine.upsertSchedule({
      name: "sched-b",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "b" },
      cwd: dir,
      limits: { maxConsecutiveFailures: 2, cooldownMs: 5_000 },
    });
    clock += 1_000;
    await engine.stepOnce();
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("open");

    // Advance past global's 5s cooldown, still well inside schedA's 30s cooldown.
    shouldFail = false;
    clock += 5_500;
    // Disable schedB temporarily so only schedA evaluates while schedA is open & global is eligible to probe.
    engine.upsertSchedule({ ...schedB, enabled: false });
    await engine.stepOnce();

    // Global must still be 'open' (NOT wedged in 'half_open') because schedA denied!
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("open");

    // Duplicate idempotencyKey must also not probe global into half_open when schedA fails dup check.
    const dupRes = store.enqueueTriggeredJob(
      {
        kind: "prompt",
        payload: { prompt: "dup" },
        cwd: dir,
        idempotencyKey: `sched:${schedA.id}:${schedA.createdAt + 1_000}`,
        triggerSource: `schedule:${schedA.id}`,
      },
      {
        scopeKey: `schedule:${schedA.id}`,
        globalPolicy: {
          maxConsecutiveFailures: 2,
          maxWindowSpendUsd: 25,
          spendWindowMs: 60_000,
          maxTriggersPerWindow: 20,
          triggerWindowMs: 60_000,
          cooldownMs: 5_000,
        },
        scopePolicy: {
          maxConsecutiveFailures: 1,
          maxWindowSpendUsd: 25,
          spendWindowMs: 60_000,
          maxTriggersPerWindow: 20,
          triggerWindowMs: 60_000,
          cooldownMs: 30_000,
        },
      },
      clock,
    );
    expect(dupRes.enqueued).toBe(false);
    expect(dupRes.deduplicated).toBe(true);
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("open");

    // Now re-enable schedB: schedB can probe global and close it cleanly.
    engine.upsertSchedule({ ...schedB, enabled: true });
    clock += 1_000;
    await engine.stepOnce();
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("closed");

    // Mesh cursorSeq guard: deliver seq 10, then replay stale seq 9 -> ignored before touching breakers/jobs.
    const actor = engine.upsertActor({
      name: "seq-actor",
      cwd: dir,
      definition: { instructions: "watch", topics: ["seq.*"] },
    });
    clock += 100;
    engine.processMeshEvent({
      id: "seq-10",
      sequence: 10,
      kind: "message",
      createdAt: clock,
      topic: "seq.hit",
      from: { id: "sender:1", name: "sender", kind: "main" },
      text: "fresh",
    });
    engine.processMeshEvent({
      id: "seq-9",
      sequence: 9,
      kind: "message",
      createdAt: clock,
      topic: "seq.hit",
      from: { id: "sender:1", name: "sender", kind: "main" },
      text: "stale",
    });
    const actorJobs = engine.listJobs({ kind: "actor_turn" });
    expect(actorJobs).toHaveLength(1);
    expect(actorJobs[0]?.idempotencyKey).toBe(`mesh:${actor.id}:10`);
  });

  it("keeps job_seq monotonic after resetBreaker + pruneTerminalJobs emptying factory_jobs", async () => {
    const dir = makeTempDir("pf-factory-cb-seq-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_200_000_000;
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 10,
        maxWindowSpendUsd: 1.0,
        spendWindowMs: 3_600_000,
        maxTriggersPerWindow: 100,
        triggerWindowMs: 60_000,
        cooldownMs: 30_000,
      },
      runPromptJob: async () => ({ result: { ok: true }, costUsd: 0.7 }),
      runActorTurn: async () => ({ result: { ok: true }, costUsd: 0.7 }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    const sched = engine.upsertSchedule({
      name: "seq-spend",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "spend" },
      cwd: dir,
    });

    // Two ticks ($0.70 + $0.70 = $1.40 >= $1.00) -> global trips open; job_seq reached 2.
    clock += 1_000;
    await engine.stepOnce();
    clock += 1_000;
    await engine.stepOnce();
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("open");

    // Reset both breakers (reset_seq = 2), then prune ALL terminal jobs so factory_jobs becomes empty!
    expect(engine.resetBreaker("global")).toBe(true);
    expect(engine.resetBreaker(`schedule:${sched.id}`)).toBe(true);
    clock += 10_000;
    const pruned = store.pruneTerminalJobs(0, false, clock + 1_000);
    expect(pruned).toBe(2);
    expect(store.listJobs()).toHaveLength(0);

    // Next job gets job_seq = 3 (> reset_seq = 2), NOT rowid = 1 (< reset_rowid = 2)!
    clock += 1_000;
    await engine.stepOnce();
    expect(store.sumRollingSpendUsd("global", 3_600_000, clock)).toBeCloseTo(0.7, 5);
    expect(store.countRollingTriggers("global", 60_000, clock)).toBe(1);

    // One more job pushes new spend to $1.40 -> trips again as expected!
    clock += 1_000;
    await engine.stepOnce();
    expect(engine.listBreakers().find((b) => b.scopeKey === "global")?.state).toBe("open");
  });

  it("migrates legacy pre-job_seq factory_jobs and reset_rowid breakers without losing watermarks", async () => {
    const dir = makeTempDir("pf-factory-legacy-seq-");
    const dbPath = path.join(dir, "factory.sqlite");
    const now = 1_700_300_000_000;

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE factory_jobs (
        id TEXT PRIMARY KEY,
        pool TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_run_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        conversation_id TEXT,
        result_json TEXT,
        error TEXT,
        idempotency_key TEXT,
        root_id TEXT,
        cwd TEXT NOT NULL,
        cost_usd REAL NOT NULL DEFAULT 0,
        trigger_source TEXT
      );
      CREATE TABLE factory_schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        cron_expr TEXT,
        interval_ms INTEGER,
        run_at INTEGER,
        job_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        pool TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        enabled INTEGER NOT NULL DEFAULT 1,
        limits_json TEXT,
        next_run_at INTEGER,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cwd TEXT NOT NULL
      );
      CREATE TABLE factory_actors (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cwd TEXT NOT NULL,
        mesh_root TEXT,
        definition_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cursor_offset INTEGER NOT NULL DEFAULT 0,
        cursor_seq INTEGER
      );
      CREATE TABLE factory_breakers (
        scope_key TEXT PRIMARY KEY,
        state TEXT NOT NULL DEFAULT 'closed',
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        trip_count INTEGER NOT NULL DEFAULT 0,
        tripped_reason TEXT,
        opened_at INTEGER,
        open_until INTEGER,
        last_failure_at INTEGER,
        last_success_at INTEGER,
        reset_rowid INTEGER,
        updated_at INTEGER NOT NULL
      );
    `);
    raw
      .prepare(
        `INSERT INTO factory_jobs (id, pool, kind, payload_json, status, priority, attempts, max_attempts, next_run_at, created_at, updated_at, cwd, cost_usd, trigger_source)
         VALUES (?, ?, ?, ?, 'Completed', 0, 0, 3, ?, ?, ?, ?, ?, ?)`,
      )
      .run("legacy-pre-reset", "default", "prompt", JSON.stringify({ prompt: "old" }), now, now, now, dir, 9.5, "schedule:s1");
    raw
      .prepare(
        `INSERT INTO factory_breakers (scope_key, state, consecutive_failures, trip_count, reset_rowid, updated_at)
         VALUES ('global', 'closed', 0, 1, 1, ?)`,
      )
      .run(now);
    raw.close();

    const store = await DaemonFactoryStore.open(dbPath);
    cleanups.push(() => store.close());

    // Pre-reset spend (rowid=1 -> migrated job_seq=1) remains masked by reset_seq=1.
    expect(store.sumRollingSpendUsd("global", 3_600_000, now)).toBe(0);

    // Enqueueing a new job allocates job_seq=2 (> reset_seq=1) and counts cleanly once claimed -> running -> completed.
    const nextJob = store.enqueueJob({ prompt: "after migration", cwd: dir, triggerSource: "schedule:s1" }, now + 100);
    const claimed = store.claimNextDueJobs(1, now + 150);
    expect(claimed.map((j) => j.id)).toEqual([nextJob.id]);
    store.markJobRunning(nextJob.id, undefined, now + 160);
    store.completeJob(nextJob.id, { ok: true }, undefined, now + 200, 1.25);
    expect(store.sumRollingSpendUsd("global", 3_600_000, now + 200)).toBeCloseTo(1.25, 5);
  });
});

describe("DaemonFactoryStore + DaemonFactoryEngine dependency DAGs and closed breaker pruning", () => {
  it("skips unchanged DAG inspections but rechecks after writes and on a bounded backstop", async () => {
    const dir = makeTempDir("pf-dag-count-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());
    let clock = 1_700_000_000_000;
    const engine = new DaemonFactoryEngine({
      store, stateDir: dir, disableTimers: true, now: () => clock,
      async runPromptJob() { return { result: "ok" }; },
      async runActorTurn() { throw new Error("unexpected actor"); },
    });
    engine.start();
    cleanups.push(() => engine.stop());
    const parent = engine.enqueueJob({ cwd: dir, prompt: "later", runAt: clock + 120_000 });
    for (let i = 0; i < 100; i++) engine.enqueueJob({ cwd: dir, prompt: `child ${i}`, dependsOn: [parent.id] });
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    cleanups.push(() => { prepare.mockRestore(); });
    const inspections = async (advance: number) => {
      prepare.mockClear();
      clock += advance;
      await engine.stepOnce();
      return prepare.mock.calls.filter(([sql]) => sql.includes("FROM factory_job_deps d")).length;
    };
    expect(await inspections(500)).toBe(100);
    expect(await inspections(500)).toBe(0);
    expect(await inspections(60_000)).toBe(100);
    expect(engine.status().jobs.WaitingDeps).toBe(100);
    await inspections(60_000);
    expect(engine.getJob(parent.id)?.status).toBe("Completed");
    expect(engine.status().jobs.Queued).toBe(100);
  });

  it.each(["local", "external", "restart"])("DAG repair observes %s commits but never rolled back edges", async mode => {
    const dir = makeTempDir("pf-dag-repair-");
    const file = path.join(dir, "factory.sqlite");
    const store = await DaemonFactoryStore.open(file);
    cleanups.push(() => store.close());
    const external = new DatabaseSync(file);
    cleanups.push(() => external.close());
    const clock = 1_700_000_000_000;
    const calls: string[] = [];
    const start = () => {
      const engine = new DaemonFactoryEngine({
        store, stateDir: dir, disableTimers: true, now: () => clock,
        async runPromptJob(job) { calls.push(job.id); return { result: "ok" }; },
        async runActorTurn() { throw new Error("unexpected actor"); },
      });
      engine.start();
      cleanups.push(() => engine.stop());
      return engine;
    };
    let engine = start();
    const parent = engine.enqueueJob({ cwd: dir, prompt: "parent", runAt: clock + 60_000 });
    const child = engine.enqueueJob({ cwd: dir, prompt: "child", dependsOn: [parent.id] });
    external.exec(`CREATE TRIGGER finish_parent AFTER INSERT ON factory_schedules BEGIN
      UPDATE factory_jobs SET status = 'Completed' WHERE status = 'Queued'; END`);
    const finish = () => store.upsertSchedule({ name: "signal", kind: "once", runAt: clock + 90_000, cwd: dir, payload: {} }, clock);
    await engine.stepOnce();
    expect(() => store.runInTransaction(() => { finish(); throw new Error("rollback"); })).toThrow("rollback");
    await engine.stepOnce();
    expect(engine.getJob(child.id)?.status).toBe("WaitingDeps");
    expect(calls).toEqual([]);
    if (mode === "local") finish();
    else external.prepare("UPDATE factory_jobs SET status = 'Completed' WHERE id = ?").run(parent.id);
    if (mode === "restart") {
      await engine.stop();
      engine = start();
      expect(engine.getJob(child.id)?.status).toBe("Queued");
    }
    await engine.stepOnce();
    await engine.stepOnce();
    expect(calls).toEqual([child.id]);
    expect(engine.getJob(child.id)?.status).toBe("Completed");
  });

  it("runs a 3-step dependency chain sequentially while pinning WaitingDeps and reporting status", async () => {
    const dir = makeTempDir("pf-factory-dag-chain-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_400_000_000;
    const order: string[] = [];
    let parkedWorktrees = 2;

    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      countParkedWorktrees: () => parkedWorktrees,
      runPromptJob: async (job) => {
        const prompt = String(job.payload.prompt ?? "");
        order.push(prompt);
        return { result: { step: prompt } };
      },
      runActorTurn: async () => ({ result: { ok: true } }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    const jobA = engine.enqueueJob({ prompt: "step-A", cwd: dir });
    const jobB = engine.enqueueJob({
      prompt: "step-B",
      cwd: dir,
      dependsOn: [jobA.id, jobA.id],
      parentJobId: jobA.id,
    });
    const jobC = engine.enqueueJob({
      prompt: "step-C",
      cwd: dir,
      dependsOn: [jobB.id],
      parentJobId: jobB.id,
    });

    expect(jobA.status).toBe("Queued");
    expect(jobB.status).toBe("WaitingDeps");
    expect(jobB.dependsOn).toEqual([jobA.id]);
    expect(jobB.parentJobId).toBe(jobA.id);
    expect(jobB.onDependencyFailure).toBe("fail");
    expect(jobC.status).toBe("WaitingDeps");
    expect(jobC.dependsOn).toEqual([jobB.id]);

    const snap0 = engine.status();
    expect(snap0.jobs.Queued).toBe(1);
    expect(snap0.jobs.WaitingDeps).toBe(2);
    expect(snap0.pins).toBe(3);
    expect(snap0.parkedWorktrees).toBe(2);

    // Step 1: only jobA runs; jobB promotes to Queued, jobC stays WaitingDeps.
    await engine.stepOnce();
    expect(order).toEqual(["step-A"]);
    expect(engine.getJob(jobA.id)?.status).toBe("Completed");
    expect(engine.getJob(jobB.id)?.status).toBe("Queued");
    expect(engine.getJob(jobC.id)?.status).toBe("WaitingDeps");

    // Step 2: jobB runs; jobC promotes to Queued.
    clock += 100;
    await engine.stepOnce();
    expect(order).toEqual(["step-A", "step-B"]);
    expect(engine.getJob(jobB.id)?.status).toBe("Completed");
    expect(engine.getJob(jobC.id)?.status).toBe("Queued");

    // Step 3: jobC runs and completes.
    clock += 100;
    parkedWorktrees = 0;
    await engine.stepOnce();
    expect(order).toEqual(["step-A", "step-B", "step-C"]);
    expect(engine.getJob(jobC.id)?.status).toBe("Completed");
    expect(engine.status().pins).toBe(0);
    expect(engine.status().parkedWorktrees).toBe(0);
  });

  it("cascades fail/block across multi-hop DAG chains and promotes skip dependents", async () => {
    const dir = makeTempDir("pf-factory-dag-policies-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_410_000_000;
    const settledIds: Array<{ id: string; status: string }> = [];
    const executed: string[] = [];

    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      runPromptJob: async (job) => {
        const prompt = String(job.payload.prompt ?? "");
        executed.push(prompt);
        if (prompt === "fail-root") throw new Error("root-boom");
        return { result: { ok: prompt } };
      },
      runActorTurn: async () => ({ result: { ok: true } }),
      onJobSettled: (job) => settledIds.push({ id: job.id, status: job.status }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    const rootFail = engine.enqueueJob({ prompt: "fail-root", maxAttempts: 1, cwd: dir });
    const hop1 = engine.enqueueJob({
      prompt: "hop-1",
      cwd: dir,
      dependsOn: [rootFail.id],
      onDependencyFailure: "fail",
    });
    const hop2 = engine.enqueueJob({
      prompt: "hop-2",
      cwd: dir,
      dependsOn: [hop1.id],
      onDependencyFailure: "fail",
    });
    const blockedChild = engine.enqueueJob({
      prompt: "blocked-child",
      cwd: dir,
      dependsOn: [rootFail.id],
      onDependencyFailure: "block",
    });
    const skipChild = engine.enqueueJob({
      prompt: "skip-child",
      cwd: dir,
      dependsOn: [rootFail.id],
      onDependencyFailure: "skip",
    });

    await engine.stepOnce();
    expect(executed).toEqual(["fail-root"]);
    expect(engine.getJob(rootFail.id)?.status).toBe("DeadLetter");

    const jHop1 = engine.getJob(hop1.id)!;
    const jHop2 = engine.getJob(hop2.id)!;
    const jBlocked = engine.getJob(blockedChild.id)!;
    const jSkip = engine.getJob(skipChild.id)!;

    expect(jHop1.status).toBe("DeadLetter");
    expect(jHop1.error).toContain(rootFail.id);
    expect(jHop2.status).toBe("DeadLetter");
    expect(jHop2.error).toContain(hop1.id);
    expect(jBlocked.status).toBe("Cancelled");
    expect(jBlocked.error).toContain(rootFail.id);
    expect(jSkip.status).toBe("Queued");

    expect(settledIds).toEqual(
      expect.arrayContaining([
        { id: rootFail.id, status: "DeadLetter" },
        { id: hop1.id, status: "DeadLetter" },
        { id: hop2.id, status: "DeadLetter" },
        { id: blockedChild.id, status: "Cancelled" },
      ]),
    );

    clock += 100;
    await engine.stepOnce();
    expect(executed).toEqual(["fail-root", "skip-child"]);
    expect(engine.getJob(skipChild.id)?.status).toBe("Completed");
  });

  it("cancels WaitingDeps jobs cleanly and rejects unknown, empty, or cyclic dependsOn", async () => {
    const dir = makeTempDir("pf-factory-dag-cancel-cycle-");
    const dbPath = path.join(dir, "factory.sqlite");
    const store = await DaemonFactoryStore.open(dbPath);
    cleanups.push(() => store.close());

    const now = 1_700_420_000_000;
    expect(() => store.enqueueJob({ prompt: "missing", dependsOn: ["job-does-not-exist"], cwd: dir }, now)).toThrow(
      /Unknown dependency/,
    );
    expect(() => store.enqueueJob({ prompt: "empty", dependsOn: ["   "], cwd: dir }, now)).toThrow(
      /non-empty job IDs/,
    );

    const jobA = store.enqueueJob({ prompt: "A", cwd: dir }, now);
    const jobB = store.enqueueJob({ prompt: "B", dependsOn: [jobA.id], cwd: dir }, now + 1);
    const jobC = store.enqueueJob({ prompt: "C", dependsOn: [jobB.id], cwd: dir }, now + 2);
    expect(jobB.status).toBe("WaitingDeps");
    expect(jobC.status).toBe("WaitingDeps");

    // Cancelling WaitingDeps jobB cancels jobB and cascades to jobC.
    const cancelledB = store.cancelJob(jobB.id, now + 10);
    expect(cancelledB.status).toBe("Cancelled");
    expect(store.getJob(jobC.id)?.status).toBe("DeadLetter");
    expect(store.getJob(jobC.id)?.error).toContain(jobB.id);

    // Transitive cycle check rejects enqueueing when upstream dependency graph contains a cycle.
    const cyc1 = store.enqueueJob({ prompt: "cyc-1", cwd: dir }, now + 20);
    const cyc2 = store.enqueueJob({ prompt: "cyc-2", dependsOn: [cyc1.id], cwd: dir }, now + 21);
    const raw = new DatabaseSync(dbPath);
    raw.prepare("INSERT INTO factory_job_deps (job_id, depends_on_job_id) VALUES (?, ?)").run(cyc1.id, cyc2.id);
    raw.close();

    expect(() => store.enqueueJob({ prompt: "cyc-3", dependsOn: [cyc2.id], cwd: dir }, now + 22)).toThrow(
      /Dependency cycle detected/,
    );
  });

  it("prunes stale closed non-global breakers via pruneStaleClosedBreakers and preserves global/open/fresh rows", async () => {
    const dir = makeTempDir("pf-factory-prune-breakers-");
    const dbPath = path.join(dir, "factory.sqlite");
    const store = await DaemonFactoryStore.open(dbPath);
    cleanups.push(() => store.close());

    const now = 1_700_500_000_000;
    const staleAt = now - 40 * 24 * 60 * 60 * 1000;
    const freshAt = now - 1 * 24 * 60 * 60 * 1000;
    const raw = new DatabaseSync(dbPath);
    const insert = raw.prepare(
      `INSERT INTO factory_breakers (scope_key, state, consecutive_failures, trip_count, open_until, updated_at)
       VALUES (?, ?, 0, 1, ?, ?)`,
    );
    insert.run("global", "closed", null, staleAt);
    insert.run("schedule:stale-closed", "closed", null, staleAt);
    insert.run("mesh:stale-closed-cooldown", "closed", now - 1_000, staleAt);
    insert.run("schedule:stale-cooldown-future", "closed", now + 60_000, staleAt);
    insert.run("schedule:stale-open", "open", now + 60_000, staleAt);
    insert.run("schedule:stale-half-open", "half_open", now + 60_000, staleAt);
    insert.run("schedule:fresh-closed", "closed", null, freshAt);
    raw.close();

    const olderThanMs = 30 * 24 * 60 * 60 * 1000;
    expect(store.pruneStaleClosedBreakers({ olderThanMs, dryRun: true, now })).toBe(2);
    expect(store.listBreakers()).toHaveLength(7);

    expect(store.pruneStaleClosedBreakers({ olderThanMs, dryRun: false, now })).toBe(2);
    const remainingKeys = store.listBreakers().map((b) => b.scopeKey);
    expect(remainingKeys).toContain("global");
    expect(remainingKeys).toContain("schedule:stale-cooldown-future");
    expect(remainingKeys).toContain("schedule:stale-open");
    expect(remainingKeys).toContain("schedule:stale-half-open");
    expect(remainingKeys).toContain("schedule:fresh-closed");
    expect(remainingKeys).not.toContain("schedule:stale-closed");
    expect(remainingKeys).not.toContain("mesh:stale-closed-cooldown");
  });

  it("fires onBreakerTripped callback with scopeKey, reason, and action when a breaker trips", async () => {
    const dir = makeTempDir("pf-factory-cb-callback-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_600_000_000;
    const trippedEvents: Array<{ scopeKey: string; reason: string; action: string }> = [];
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 1,
        maxWindowSpendUsd: 0,
        maxTriggersPerWindow: 0,
        cooldownMs: 5_000,
      },
      runPromptJob: async () => {
        throw new Error("boom");
      },
      runActorTurn: async () => ({ result: { ok: true } }),
      onBreakerTripped: (event) => trippedEvents.push({ scopeKey: event.scopeKey, reason: event.reason, action: event.action }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    const sched = engine.upsertSchedule({
      name: "trip-notify",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "ping" },
      cwd: dir,
    });

    clock += 1_000;
    await engine.stepOnce();

    expect(trippedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scopeKey: "global", action: "TripFailureLimit" }),
        expect.objectContaining({ scopeKey: `schedule:${sched.id}`, action: "TripFailureLimit" }),
      ]),
    );
  });

  it("protects Completed upstream jobs referenced by WaitingDeps children during GC", async () => {
    const dir = makeTempDir("pf-factory-dag-gc-guard-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    const t0 = 1_700_700_000_000;
    const upDone = store.enqueueJob({ prompt: "done-upstream", priority: 10, cwd: dir }, t0);
    const upPending = store.enqueueJob({ prompt: "slow-upstream", cwd: dir }, t0);
    const child = store.enqueueJob({
      prompt: "waiting-child",
      cwd: dir,
      dependsOn: [upDone.id, upPending.id],
      onDependencyFailure: "fail",
    }, t0);
    expect(child.status).toBe("WaitingDeps");

    const claimedDone = store.claimNextDueJobs(1, t0 + 100);
    expect(claimedDone.map((j) => j.id)).toEqual([upDone.id]);
    store.markJobRunning(upDone.id, undefined, t0 + 150);
    store.completeJobWithDag(upDone.id, { ok: true }, undefined, t0 + 200);

    // WaitingDeps child still awaits upPending, so GC must preserve Completed upDone.
    expect(store.pruneTerminalJobs(0, true, t0 + 10_000)).toBe(0);
    expect(store.pruneTerminalJobs(0, false, t0 + 10_000)).toBe(0);
    expect(store.getJob(upDone.id)?.status).toBe("Completed");
    expect(store.getJob(child.id)?.status).toBe("WaitingDeps");

    // Once upPending completes, child promotes cleanly and both upstreams become prunable.
    const claimedPending = store.claimNextDueJobs(1, t0 + 300);
    expect(claimedPending.map((j) => j.id)).toEqual([upPending.id]);
    store.markJobRunning(upPending.id, undefined, t0 + 350);
    const res = store.completeJobWithDag(upPending.id, { ok: true }, undefined, t0 + 400);
    expect(res.dag.promoted.map((j) => j.id)).toEqual([child.id]);
    expect(store.getJob(child.id)?.status).toBe("Queued");

    expect(store.pruneTerminalJobs(0, true, t0 + 10_000)).toBe(2);
    expect(store.pruneTerminalJobs(0, false, t0 + 10_000)).toBe(2);
  });

  it("drops dangling dependency edges when a Completed upstream is pruned so the child can still retry", async () => {
    const dir = makeTempDir("pf-factory-dag-dangling-edge-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    const t0 = 1_701_000_000_000;
    const parent = store.enqueueJob({ prompt: "parent", cwd: dir }, t0);
    const child = store.enqueueJob({ prompt: "child", maxAttempts: 1, dependsOn: [parent.id], cwd: dir }, t0 + 1);
    store.claimNextDueJobs(1, t0 + 100);
    store.markJobRunning(parent.id, undefined, t0 + 150);
    store.completeJobWithDag(parent.id, { ok: true }, undefined, t0 + 200);
    expect(store.getJob(child.id)?.status).toBe("Queued");
    store.claimNextDueJobs(1, t0 + 300);
    store.markJobRunning(child.id, undefined, t0 + 350);
    store.failJobWithDag(child.id, "boom", () => 0, t0 + 10_000);
    expect(store.getJob(child.id)?.status).toBe("DeadLetter");

    expect(store.pruneTerminalJobs(5_000, false, t0 + 12_000)).toBe(1);
    expect(store.getJob(parent.id)).toBeUndefined();
    const retried = store.retryJobWithDag(child.id, { cascade: false }, t0 + 13_000);
    expect(retried.job.status).toBe("Queued");
  });

  it("preserves explicit future runAt when promoting a WaitingDeps job to Queued", async () => {
    const dir = makeTempDir("pf-factory-dag-runat-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    const t0 = 1_700_800_000_000;
    const futureRunAt = t0 + 60_000;
    const parent = store.enqueueJob({ prompt: "parent", cwd: dir }, t0);
    const delayedChild = store.enqueueJob({
      prompt: "delayed-child",
      cwd: dir,
      dependsOn: [parent.id],
      runAt: futureRunAt,
    }, t0);
    expect(delayedChild.status).toBe("WaitingDeps");

    const claimedParent = store.claimNextDueJobs(1, t0 + 10);
    expect(claimedParent.map((j) => j.id)).toEqual([parent.id]);
    store.markJobRunning(parent.id, undefined, t0 + 15);
    const settled = store.completeJobWithDag(parent.id, { ok: true }, undefined, t0 + 20);
    expect(settled.dag.promoted.map((j) => j.id)).toEqual([delayedChild.id]);

    const promotedChild = store.getJob(delayedChild.id)!;
    expect(promotedChild.status).toBe("Queued");
    expect(promotedChild.nextRunAt).toBe(futureRunAt);
    expect(store.claimNextDueJobs(1, t0 + 1_000)).toHaveLength(0);
    expect(store.claimNextDueJobs(1, futureRunAt).map((j) => j.id)).toEqual([delayedChild.id]);
  });

  it("retries a DAG subtree in topological order with retryJobWithDag and respects diamond upstream failures", async () => {
    const dir = makeTempDir("pf-factory-dag-subtree-retry-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    const t0 = 1_700_900_000_000;
    const root = store.enqueueJob({ prompt: "root", maxAttempts: 1, cwd: dir }, t0);
    const externalFail = store.enqueueJob({ prompt: "external-fail", maxAttempts: 1, cwd: dir }, t0 + 1);
    const childA = store.enqueueJob({ prompt: "child-A", dependsOn: [root.id], cwd: dir }, t0 + 2);
    const childB = store.enqueueJob({ prompt: "child-B", dependsOn: [root.id], cwd: dir }, t0 + 3);
    const diamondOk = store.enqueueJob(
      { prompt: "diamond-ok", dependsOn: [childA.id, childB.id], cwd: dir },
      t0 + 4,
    );
    const skipChild = store.enqueueJob(
      { prompt: "skip-child", dependsOn: [root.id], onDependencyFailure: "skip", cwd: dir },
      t0 + 5,
    );
    const blockedByExternal = store.enqueueJob(
      { prompt: "blocked-by-external", dependsOn: [childA.id, externalFail.id], cwd: dir },
      t0 + 6,
    );
    const downstreamOfBlocked = store.enqueueJob(
      { prompt: "downstream-of-blocked", dependsOn: [blockedByExternal.id], cwd: dir },
      t0 + 7,
    );
    const skipWithExternal = store.enqueueJob(
      {
        prompt: "skip-with-external",
        dependsOn: [childA.id, externalFail.id],
        onDependencyFailure: "skip",
        maxAttempts: 1,
        cwd: dir,
      },
      t0 + 8,
    );

    // Fail externalFail -> cascades to blockedByExternal & downstreamOfBlocked; skipWithExternal stays WaitingDeps on childA.
    store.claimNextDueJobs(2, t0 + 10);
    store.markJobRunning(externalFail.id, undefined, t0 + 11);
    store.failJobWithDag(externalFail.id, "ext boom", () => 0, t0 + 12);
    expect(store.getJob(blockedByExternal.id)?.status).toBe("DeadLetter");
    expect(store.getJob(downstreamOfBlocked.id)?.status).toBe("DeadLetter");

    // Fail root -> cascades to childA, childB, diamondOk; skipChild promotes and completes.
    store.markJobRunning(root.id, undefined, t0 + 13);
    store.failJobWithDag(root.id, "root boom", () => 0, t0 + 14);
    expect(store.getJob(root.id)?.status).toBe("DeadLetter");
    expect(store.getJob(childA.id)?.status).toBe("DeadLetter");
    expect(store.getJob(childB.id)?.status).toBe("DeadLetter");
    expect(store.getJob(diamondOk.id)?.status).toBe("DeadLetter");
    expect(store.getJob(skipChild.id)?.status).toBe("Queued");

    store.claimNextDueJobs(1, t0 + 20);
    store.markJobRunning(skipChild.id, undefined, t0 + 21);
    store.completeJobWithDag(skipChild.id, { ok: true }, undefined, t0 + 22);
    expect(store.getJob(skipChild.id)?.status).toBe("Completed");
    expect(store.getJob(skipWithExternal.id)?.status).toBe("Queued");
    store.claimNextDueJobs(1, t0 + 23);
    store.markJobRunning(skipWithExternal.id, undefined, t0 + 24);
    store.failJobWithDag(skipWithExternal.id, "skip child own failure", () => 0, t0 + 25);
    expect(store.getJob(skipWithExternal.id)?.status).toBe("DeadLetter");

    // Cannot retry childA while root is still DeadLetter.
    expect(() => store.retryJobWithDag(childA.id, { cascade: false }, t0 + 30)).toThrow(/upstream dependency/);

    // Cascade retry from root:
    // - root -> Queued
    // - childA, childB, diamondOk -> WaitingDeps (in topological order, childA/childB before diamondOk)
    // - skipChild stays Completed (skipped)
    // - blockedByExternal and downstreamOfBlocked stay DeadLetter (externalFail still DeadLetter)
    // - skipWithExternal -> WaitingDeps (skip policy ignores externalFail, waits on childA)
    const result = store.retryJobWithDag(root.id, { cascade: true }, t0 + 40);
    expect(result.job.status).toBe("Queued");
    expect(result.job.attempts).toBe(0);
    expect(result.job.error).toBeUndefined();

    const retriedIds = result.retriedDescendants.map((j) => j.id);
    expect(retriedIds).toEqual([childA.id, childB.id, diamondOk.id, skipWithExternal.id]);
    expect(
      result.retriedDescendants.every(
        (j) =>
          j.status === "WaitingDeps" &&
          j.attempts === 0 &&
          j.error === undefined &&
          j.finishedAt === undefined,
      ),
    ).toBe(true);
    expect(store.getJob(skipChild.id)?.status).toBe("Completed");
    expect(store.getJob(blockedByExternal.id)?.status).toBe("DeadLetter");
    expect(store.getJob(downstreamOfBlocked.id)?.status).toBe("DeadLetter");

    // Non-cascade retry leaves descendants alone.
    const root2 = store.enqueueJob({ prompt: "root2", maxAttempts: 1, cwd: dir }, t0 + 50);
    const child2 = store.enqueueJob({ prompt: "child2", dependsOn: [root2.id], cwd: dir }, t0 + 51);
    store.claimNextDueJobs(2, t0 + 60);
    store.markJobRunning(root2.id, undefined, t0 + 61);
    store.failJobWithDag(root2.id, "boom2", () => 0, t0 + 62);
    expect(store.getJob(child2.id)?.status).toBe("DeadLetter");

    const single = store.retryJobWithDag(root2.id, { cascade: false }, t0 + 70);
    expect(single.job.status).toBe("Queued");
    expect(single.retriedDescendants).toEqual([]);
    expect(store.getJob(child2.id)?.status).toBe("DeadLetter");

    // Running root cannot be retried.
    expect(store.claimNextDueJobs(1, t0 + 71).map((j) => j.id)).toEqual([root2.id]);
    store.markJobRunning(root2.id, undefined, t0 + 72);
    expect(() => store.retryJobWithDag(root2.id, { cascade: true }, t0 + 73)).toThrow(/active factory job/);
  });

  it("preserves top-level injectUpstream in normalizePayload when enqueueing directly", async () => {
    const dir = makeTempDir("pf-factory-inject-optout-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    const job = store.enqueueJob({ prompt: "no upstream", injectUpstream: false, cwd: dir }, 1_700_000_000_000);
    expect(job.payload.injectUpstream).toBe(false);
    expect(store.getJob(job.id)?.payload.injectUpstream).toBe(false);
  });
});

describe("DaemonFactoryStore factory events and job checkpoints", () => {
  const checkpoint = (overrides: Record<string, unknown> = {}) =>
    ({
      version: 1,
      resumable: false,
      attempt: 1,
      stage: "worktree_ready",
      conversationId: "conv-1",
      updatedAt: 1,
      ...overrides,
    }) as never;

  it("persists events in seq order, filters by topic/afterSeq/limit, and prunes to the newest rows", async () => {
    const dir = makeTempDir("pf-factory-events-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    const first = store.appendFactoryEvent(
      { topic: "factory.job.completed", source: "t", jobId: "j1", cwd: dir, originActorId: "a1", hopDepth: 2, payload: { x: 1 } },
      10,
    );
    expect(first).toMatchObject({
      seq: 1,
      topic: "factory.job.completed",
      jobId: "j1",
      originActorId: "a1",
      hopDepth: 2,
      payload: { x: 1 },
      createdAt: 10,
    });
    expect(first.id).toMatch(/^fevt-/);

    for (let i = 0; i < 11; i++) {
      store.appendFactoryEvent({ topic: i % 2 ? "factory.job.failed" : "factory.breaker.tripped", source: "t", payload: { i } }, 20 + i, 5);
    }
    const kept = store.listFactoryEvents({ limit: 1000 });
    expect(kept.map((e) => e.seq)).toEqual([8, 9, 10, 11, 12]);
    expect(store.listFactoryEvents({ afterSeq: 10 }).map((e) => e.seq)).toEqual([11, 12]);
    expect(store.listFactoryEvents({ topic: "factory.job.*" }).every((e) => e.topic === "factory.job.failed")).toBe(true);
    expect(store.listFactoryEvents({ topic: "factory.breaker.tripped", limit: 2 })).toHaveLength(2);
    expect(store.listFactoryEvents({ limit: 3 }).map((e) => e.seq)).toEqual([8, 9, 10]);
  });

  it("bounds stored events at the default cap", async () => {
    const dir = makeTempDir("pf-factory-events-cap-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());
    const { MAX_STORED_FACTORY_EVENTS } = await import("../src/daemon/factory-events.js");
    for (let i = 0; i < MAX_STORED_FACTORY_EVENTS + 20; i++) {
      store.appendFactoryEvent({ topic: "factory.job.completed", source: "t", payload: {} }, i);
    }
    const raw = new DatabaseSync(path.join(dir, "factory.sqlite"));
    const row = raw.prepare("SELECT COUNT(*) AS n, MIN(seq) AS lo, MAX(seq) AS hi FROM factory_events").get() as {
      n: number;
      lo: number;
      hi: number;
    };
    raw.close();
    expect(row.n).toBe(MAX_STORED_FACTORY_EVENTS);
    expect(row.hi).toBe(MAX_STORED_FACTORY_EVENTS + 20);
    expect(row.lo).toBe(21);
  });

  it("migrates a DB created without checkpoint/cursor columns idempotently", async () => {
    const dir = makeTempDir("pf-factory-w6-migrate-");
    const dbPath = path.join(dir, "factory.sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE factory_jobs (
        id TEXT PRIMARY KEY, pool TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
        next_run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, started_at INTEGER,
        finished_at INTEGER, conversation_id TEXT, result_json TEXT, error TEXT, idempotency_key TEXT, root_id TEXT,
        parent_job_id TEXT, on_dep_failure TEXT, cwd TEXT NOT NULL, cost_usd REAL NOT NULL DEFAULT 0,
        trigger_source TEXT, job_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE factory_actors (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, cwd TEXT NOT NULL, mesh_root TEXT, definition_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle', enabled INTEGER NOT NULL DEFAULT 1, last_run_at INTEGER, last_error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, cursor_offset INTEGER NOT NULL DEFAULT 0, cursor_seq INTEGER
      );
      INSERT INTO factory_actors (id, name, cwd, definition_json, created_at, updated_at)
        VALUES ('act-old', 'old', '${dir}', '{"instructions":"x"}', 1, 1);
      INSERT INTO factory_jobs (id, pool, kind, payload_json, status, next_run_at, created_at, updated_at, cwd)
        VALUES ('job-old', 'default', 'prompt', '{"prompt":"p"}', 'Queued', 1, 1, 1, '${dir}');
    `);
    raw.close();

    for (let round = 0; round < 2; round++) {
      const store = await DaemonFactoryStore.open(dbPath);
      expect(store.getActor("act-old")?.factoryCursorSeq).toBe(0);
      expect(store.getJob("job-old")?.checkpoint).toBeUndefined();
      expect(store.appendFactoryEvent({ topic: "factory.job.completed", source: "t" }, round).seq).toBe(round + 1);
      store.close();
    }
    const check = new DatabaseSync(dbPath);
    const cols = (table: string) =>
      (check.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name);
    expect(cols("factory_jobs").filter((c) => c === "checkpoint_json")).toHaveLength(1);
    expect(cols("factory_actors").filter((c) => c === "factory_cursor_seq")).toHaveLength(1);
    check.close();
  });

  it("keeps the actor factory cursor monotonic and toggles enabled without side effects", async () => {
    const dir = makeTempDir("pf-factory-cursor-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());
    const actor = store.upsertActor({ name: "a", cwd: dir, definition: { instructions: "x" } }, 1);
    expect(actor.factoryCursorSeq).toBe(0);
    store.updateActorFactoryCursor(actor.id, 5);
    store.updateActorFactoryCursor(actor.id, 3);
    expect(store.getActor(actor.id)?.factoryCursorSeq).toBe(5);
    // Re-upserting the definition keeps the cursor.
    store.upsertActor({ name: "a", cwd: dir, definition: { instructions: "y" } }, 2);
    expect(store.getActor(actor.id)?.factoryCursorSeq).toBe(5);
    expect(store.setActorEnabled(actor.id, false, 3)?.enabled).toBe(false);
    expect(store.setActorEnabled(actor.id, true, 4)?.enabled).toBe(true);
    expect(store.setActorEnabled("missing", true)).toBeUndefined();
  });

  it("preserves checkpoints as resumable across recovery and clears them on complete/fail/retry/cancel", async () => {
    const dir = makeTempDir("pf-factory-checkpoint-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());
    let t = 1_700_000_000_000;

    const start = (prompt: string, maxAttempts = 3) => {
      const job = store.enqueueJob({ prompt, maxAttempts, cwd: dir }, ++t);
      store.claimNextDueJobs(1, ++t);
      expect(store.updateJobCheckpoint(job.id, checkpoint())).toBe(true);
      store.markJobRunning(job.id, "conv-1", ++t);
      return job;
    };

    // Queued/terminal jobs reject checkpoint writes.
    const idle = store.enqueueJob({ prompt: "idle", cwd: dir }, ++t);
    expect(store.updateJobCheckpoint(idle.id, checkpoint())).toBe(false);
    store.cancelJob(idle.id, ++t);

    // Recovery keeps the checkpoint and marks it resumable.
    const recovered = start("recover");
    expect(store.getJob(recovered.id)?.checkpoint?.resumable).toBe(false);
    const recoverAt = ++t;
    expect(store.recoverInflightJobsWithDag(recoverAt).requeued).toBe(1);
    const afterRecovery = store.getJob(recovered.id)!;
    expect(afterRecovery.status).toBe("RetryWait");
    expect(afterRecovery.checkpoint).toMatchObject({ resumable: true, recoveredAt: recoverAt, stage: "worktree_ready" });

    // Cancel after recovery clears it.
    const cancelled = start("cancel");
    store.recoverInflightJobsWithDag(++t);
    expect(store.getJob(cancelled.id)?.checkpoint?.resumable).toBe(true);
    expect(store.cancelJob(cancelled.id, ++t).checkpoint).toBeUndefined();

    // Complete clears it.
    const done = start("complete");
    expect(store.completeJob(done.id, { ok: true }, undefined, ++t)?.checkpoint).toBeUndefined();

    // Fail into retry-wait clears it, and so does terminal failure.
    const retrying = start("retry-wait", 2);
    expect(store.failJob(retrying.id, "boom", () => 10, ++t)?.status).toBe("RetryWait");
    expect(store.getJob(retrying.id)?.checkpoint).toBeUndefined();
    const dead = start("dead", 1);
    expect(store.failJob(dead.id, "boom", () => 10, ++t)?.status).toBe("DeadLetter");
    expect(store.getJob(dead.id)?.checkpoint).toBeUndefined();

    // Retry clears it.
    expect(store.retryJob(recovered.id, ++t).checkpoint).toBeUndefined();

    // A raw read confirms the column itself is cleared, not just hidden.
    const raw = new DatabaseSync(path.join(dir, "factory.sqlite"));
    const rows = raw.prepare("SELECT COUNT(*) AS n FROM factory_jobs WHERE checkpoint_json IS NOT NULL").get() as { n: number };
    raw.close();
    expect(rows.n).toBe(0);
  });

  it("reports breaker recovery from recordTriggerOutcome and resetBreakerDetailed", async () => {
    const dir = makeTempDir("pf-factory-breaker-recover-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());
    const policy = {
      maxConsecutiveFailures: 2,
      maxWindowSpendUsd: 0,
      spendWindowMs: 3_600_000,
      maxTriggersPerWindow: 0,
      triggerWindowMs: 3_600_000,
      cooldownMs: 5_000,
    };
    const t = 1_700_000_000_000;
    expect(store.recordTriggerOutcome("s", "failed", policy, t).tripped).toBeUndefined();
    const trip = store.recordTriggerOutcome("s", "failed", policy, t + 1);
    expect(trip.tripped).toMatchObject({ scopeKey: "s", action: "TripFailureLimit", reason: "Consecutive failures 2 reached limit 2" });
    expect(trip.breaker.state).toBe("open");
    const ok = store.recordTriggerOutcome("s", "completed", policy, t + 2);
    expect(ok.recovered).toEqual({ scopeKey: "s", previousState: "open" });
    expect(ok.breaker).toMatchObject({ state: "closed", consecutiveFailures: 0 });
    expect(store.recordTriggerOutcome("s", "completed", policy, t + 3).recovered).toBeUndefined();

    store.recordTriggerOutcome("s", "failed", policy, t + 4);
    store.recordTriggerOutcome("s", "failed", policy, t + 5);
    expect(store.resetBreakerDetailed("s", t + 6)).toEqual({ reset: true, recovered: { scopeKey: "s", previousState: "open" } });
    expect(store.resetBreakerDetailed("s", t + 7)).toEqual({ reset: true });
    expect(store.resetBreakerDetailed("nope", t + 8)).toEqual({ reset: false });
  });
});

describe("DaemonFactoryEngine factory events", () => {
  async function setup(opts: {
    maxRssBytes?: number;
    measureRssBytes?: () => number;
    runPromptJob?: () => Promise<{ result: unknown; costUsd?: number }>;
    runActorTurn?: () => Promise<{ result: unknown; costUsd?: number }>;
    breakerPolicy?: ConstructorParameters<typeof DaemonFactoryEngine>[0]["breakerPolicy"];
    isClosing?: () => boolean;
  } = {}) {
    const dir = makeTempDir("pf-factory-engine-events-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());
    let clock = 1_700_000_000_000;
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      ...(opts.breakerPolicy ? { breakerPolicy: opts.breakerPolicy } : {}),
      ...(opts.maxRssBytes ? { maxRssBytes: opts.maxRssBytes, measureRssBytes: opts.measureRssBytes! } : {}),
      ...(opts.isClosing ? { isClosing: opts.isClosing } : {}),
      runPromptJob: opts.runPromptJob ?? (async () => ({ result: { ok: true } })),
      runActorTurn: opts.runActorTurn ?? (async () => ({ result: { ok: true } })),
    });
    engine.start();
    cleanups.push(() => engine.stop());
    return { dir, store, engine, advance: (ms: number) => (clock += ms), now: () => clock };
  }

  const actorJobs = (engine: DaemonFactoryEngine, actorId: string) =>
    engine.listJobs({ kind: "actor_turn" }).filter((j) => j.payload.actorId === actorId);

  it("dispatches factory.job.completed to a subscribed actor with hop, origin, idempotency and cursor", async () => {
    const { dir, store, engine } = await setup();
    const actor = engine.upsertActor({
      name: "watcher",
      cwd: dir,
      definition: { instructions: "x", topics: ["factory.job.completed"] },
    });
    const job = engine.enqueueJob({ prompt: "work", cwd: dir });
    await engine.stepOnce();

    const events = engine.listEvents({ topic: "factory.job.completed" });
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event).toMatchObject({ jobId: job.id, source: "factory.engine", cwd: dir, payload: { status: "Completed", kind: "prompt" } });

    const jobs = actorJobs(engine, actor.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      status: "Queued",
      pool: `actor:${actor.id}`,
      triggerSource: `factory:${actor.id}`,
      idempotencyKey: `factory:${actor.id}:${event.seq}`,
      payload: { originActorId: actor.id, hopDepth: 1 },
    });
    expect(String(jobs[0]!.payload.message)).toContain("topic: factory.job.completed");
    expect(store.getActor(actor.id)?.factoryCursorSeq).toBe(event.seq);
  });

  it("does not dispatch to disabled actors, already-seen seqs, self-origin or hop-limited events", async () => {
    const { dir, store, engine } = await setup();
    const make = (name: string) =>
      engine.upsertActor({ name, cwd: dir, definition: { instructions: "x", topics: ["factory.custom.*"] } });
    const disabled = make("disabled");
    engine.setActorEnabled(disabled.id, false);
    const seen = make("seen");
    const selfy = make("selfy");
    const hopper = make("hopper");
    store.updateActorFactoryCursor(seen.id, 1_000);

    // Self-origin only blocks the origin actor; hop >= 3 blocks everyone.
    const selfEvent = engine.emitExternalEvent({ topic: "factory.custom.a", originActorId: selfy.id, payload: {} })!;
    expect(actorJobs(engine, selfy.id)).toHaveLength(0);
    expect(actorJobs(engine, hopper.id).map((j) => j.idempotencyKey)).toEqual([`factory:${hopper.id}:${selfEvent.seq}`]);
    engine.emitExternalEvent({ topic: "factory.custom.b", hopDepth: 3, payload: {} });
    expect(actorJobs(engine, hopper.id)).toHaveLength(1);
    engine.emitExternalEvent({ topic: "factory.custom.c", hopDepth: 2, payload: {} });
    expect(actorJobs(engine, hopper.id).map((j) => j.payload.hopDepth).sort()).toEqual([1, 3]);

    expect(actorJobs(engine, disabled.id)).toHaveLength(0);
    expect(actorJobs(engine, seen.id)).toHaveLength(0);
    expect(store.getActor(seen.id)?.factoryCursorSeq).toBe(1_000);
    // Disabling emits nothing.
    expect(engine.listEvents({ topic: "factory.actor*" })).toHaveLength(0);
  });

  it("keeps actor_turn results out of wildcard subscribers and uses actor_turn topics only", async () => {
    const { dir, engine } = await setup();
    const star = engine.upsertActor({ name: "star", cwd: dir, definition: { instructions: "x", topics: ["*", "factory.*"] } });
    const worker = engine.upsertActor({ name: "worker", cwd: dir, definition: { instructions: "x" } });
    const explicit = engine.upsertActor({
      name: "explicit",
      cwd: dir,
      definition: { instructions: "x", topics: ["factory.actor_turn.completed"] },
    });

    const { job } = engine.tellActor(worker.id, "hello");
    await engine.stepOnce();

    const topics = engine.listEvents().map((e) => e.topic);
    expect(topics).toContain("factory.actor_turn.completed");
    expect(topics.some((t) => t.startsWith("factory.job."))).toBe(false);
    const turnEvent = engine.listEvents({ topic: "factory.actor_turn.completed" })[0]!;
    expect(turnEvent).toMatchObject({ jobId: job.id, originActorId: worker.id });
    expect(turnEvent.hopDepth ?? 0).toBe(0);
    // Only the actor naming the actor_turn namespace receives it.
    expect(actorJobs(engine, explicit.id)).toHaveLength(1);
    expect(actorJobs(engine, star.id)).toHaveLength(0);
  });

  it("emits failed, dead_letter, cancelled and requeued job events and listener errors are swallowed", async () => {
    let calls = 0;
    const { dir, engine, advance } = await setup({
      runPromptJob: async () => {
        calls++;
        throw new Error("boom");
      },
    });
    const seen: string[] = [];
    const unsub = engine.onFactoryEvent((e) => {
      seen.push(e.topic);
      throw new Error("listener exploded");
    });

    const job = engine.enqueueJob({ prompt: "p", maxAttempts: 2, cwd: dir });
    await engine.stepOnce();
    expect(engine.getJob(job.id)?.status).toBe("RetryWait");
    advance(2_000);
    await engine.stepOnce();
    expect(engine.getJob(job.id)?.status).toBe("DeadLetter");
    expect(calls).toBe(2);
    expect(seen).toEqual(["factory.job.failed", "factory.job.requeued", "factory.job.dead_letter"]);

    engine.retryJob(job.id);
    expect(seen.at(-1)).toBe("factory.job.requeued");
    engine.cancelJob(job.id);
    expect(seen.at(-1)).toBe("factory.job.cancelled");

    unsub();
    engine.emitExternalEvent({ topic: "factory.custom.after", payload: {} });
    expect(seen).not.toContain("factory.custom.after");
    expect(engine.listEvents({ topic: "factory.custom.after" })).toHaveLength(1);
  });

  it("applies RSS hysteresis and emits exactly one event per backpressure transition", async () => {
    let rss = 0;
    const { engine } = await setup({ maxRssBytes: 1_000, measureRssBytes: () => rss });
    const changes: boolean[] = [];
    engine.onFactoryEvent((e) => {
      if (e.topic.startsWith("factory.backpressure.")) changes.push(e.topic.endsWith("active"));
    });
    for (const [measured, active] of [
      [900, false],
      [1_000, true],
      [950, true],
      [850, true],
      [801, true],
      [800, false],
      [900, false],
      [999, false],
      [1_200, true],
    ] as const) {
      rss = measured;
      await engine.stepOnce();
      expect(engine.status().rssBackpressure, `rss=${measured}`).toBe(active);
    }
    expect(changes).toEqual([true, false, true]);
    expect(engine.listEvents({ topic: "factory.backpressure.*" }).map((e) => e.topic)).toEqual([
      "factory.backpressure.active",
      "factory.backpressure.cleared",
      "factory.backpressure.active",
    ]);
  });

  it("emits factory.breaker.tripped and factory.breaker.recovered on transitions", async () => {
    let fail = true;
    const { dir, engine } = await setup({
      breakerPolicy: { maxConsecutiveFailures: 2, maxWindowSpendUsd: 0, maxTriggersPerWindow: 0, cooldownMs: 5_000 },
      runPromptJob: async () => {
        if (fail) throw new Error("boom");
        return { result: { ok: true } };
      },
    });
    for (let i = 0; i < 2; i++) {
      engine.enqueueJob({ prompt: `f${i}`, maxAttempts: 1, cwd: dir });
      await engine.stepOnce();
    }
    const tripped = engine.listEvents({ topic: "factory.breaker.tripped" });
    expect(tripped).toHaveLength(1);
    expect(tripped[0]).toMatchObject({ scopeKey: "global", payload: { action: "TripFailureLimit", scopeKey: "global" } });

    fail = false;
    engine.enqueueJob({ prompt: "ok", cwd: dir });
    await engine.stepOnce();
    expect(engine.listEvents({ topic: "factory.breaker.recovered" })).toHaveLength(1);
    expect(engine.listEvents({ topic: "factory.breaker.recovered" })[0]).toMatchObject({
      scopeKey: "global",
      payload: { previousState: "open" },
    });
    // A further success does not re-announce recovery; an operator reset of a closed breaker is silent.
    engine.enqueueJob({ prompt: "ok2", cwd: dir });
    await engine.stepOnce();
    engine.resetBreaker("global");
    expect(engine.listEvents({ topic: "factory.breaker.recovered" })).toHaveLength(1);
  });

  it("exposes job checkpoints through the engine and never throws out of emit", async () => {
    let release: (() => void) | undefined;
    const { dir, engine } = await setup({
      runPromptJob: () =>
        new Promise((resolve) => {
          release = () => resolve({ result: { ok: true } });
        }),
    });
    const job = engine.enqueueJob({ prompt: "long", cwd: dir });
    const stepping = engine.stepOnce();
    await vi.waitFor(() => expect(engine.getJob(job.id)?.status).toBe("Running"));
    expect(
      engine.updateJobCheckpoint(job.id, {
        version: 1,
        resumable: false,
        attempt: 1,
        stage: "initial_turn_done",
        conversationId: "c",
        updatedAt: 5,
      }),
    ).toBe(true);
    expect(engine.getJobCheckpoint(job.id)?.stage).toBe("initial_turn_done");
    expect(engine.getJob(job.id)?.checkpoint?.stage).toBe("initial_turn_done");
    release?.();
    await stepping;
    expect(engine.getJob(job.id)?.status).toBe("Completed");
    expect(engine.getJobCheckpoint(job.id)).toBeUndefined();
    expect(engine.emitExternalEvent({ topic: "factory.custom.x", payload: { big: 1n as unknown as number } })).toBeDefined();
  });

  it("attributes actor_turn events to executing actor, propagates tell/ask/retry origin & hops, and enforces max hop", async () => {
    const { dir, store, engine } = await setup();
    const sender = engine.upsertActor({
      name: "sender",
      cwd: dir,
      definition: { instructions: "s", topics: [] },
    });
    const target = engine.upsertActor({
      name: "target",
      cwd: dir,
      definition: { instructions: "t", topics: ["factory.actor_turn.*"] },
    });

    // Trigger target via tellActor with sender origin + hopDepth 1: completion must attribute origin to target,
    // carry hopDepth 1, and NOT re-trigger target on its own actor_turn completion.
    const { job: toldJob } = engine.tellActor(target.id, "ping", { n: 1 }, dir, {
      originActorId: sender.id,
      hopDepth: 1,
    });
    expect(toldJob.payload.originActorId).toBe(sender.id);
    expect(toldJob.payload.hopDepth).toBe(1);
    await engine.stepOnce();

    const turnEvents = engine.listEvents({ topic: "factory.actor_turn.completed" });
    expect(turnEvents).toHaveLength(1);
    expect(turnEvents[0]?.originActorId).toBe(target.id);
    expect(turnEvents[0]?.hopDepth).toBe(1);
    expect(actorJobs(engine, target.id)).toHaveLength(1);

    // askActor also propagates originActorId and hopDepth.
    const asked = await (async () => {
      const p = engine.askActor(sender.id, "ask-ping", undefined, 5_000, dir, {
        originActorId: target.id,
        hopDepth: 2,
      });
      await engine.stepOnce();
      return p;
    })();
    expect(asked.job.payload.originActorId).toBe(target.id);
    expect(asked.job.payload.hopDepth).toBe(2);

    // Drain any pending actor_turn queued by askActor before seeding the DAG retry chain.
    await engine.stepOnce();

    // retryJobWithDag stamps originActorId and Math.max(prevHop, callerHop) onto root + cascaded descendants.
    const root = engine.enqueueJob({ prompt: "root", cwd: dir, maxAttempts: 1, payload: { hopDepth: 1 } });
    const child = engine.enqueueJob({ prompt: "child", cwd: dir, dependsOn: [root.id] });
    const claimed1 = store.claimNextDueJobs(10, 1_700_000_000_050);
    expect(claimed1.some((j) => j.id === root.id)).toBe(true);
    store.markJobRunning(root.id, "job-root");
    store.failJobWithDag(root.id, "boom", () => 0, 1_700_000_000_100);
    expect(engine.getJob(child.id)?.status).toBe("DeadLetter");

    const retried = engine.retryJob(root.id, { cascade: true, originActorId: sender.id, hopDepth: 2 });
    expect(retried.payload.originActorId).toBe(sender.id);
    expect(retried.payload.hopDepth).toBe(2);
    expect(retried.retriedDescendants).toEqual([child.id]);
    expect(engine.getJob(child.id)?.payload.originActorId).toBe(sender.id);
    expect(engine.getJob(child.id)?.payload.hopDepth).toBe(2);

    // Retrying with a lower hopDepth (0) never downgrades an existing higher hopDepth (2).
    const claimed2 = store.claimNextDueJobs(10, 1_700_000_000_150);
    expect(claimed2.some((j) => j.id === root.id)).toBe(true);
    store.markJobRunning(root.id, "job-root-2");
    store.failJobWithDag(root.id, "boom2", () => 0, 1_700_000_000_200);
    const nonDowngraded = engine.retryJob(root.id, { cascade: true, originActorId: target.id, hopDepth: 0 });
    expect(nonDowngraded.payload.originActorId).toBe(target.id);
    expect(nonDowngraded.payload.hopDepth).toBe(2);
    expect(engine.getJob(child.id)?.payload.hopDepth).toBe(2);
  });

  it("skips failure cascading, breaker mutation, and error status during closing shutdown and requeues cleanly", async () => {
    let closing = false;
    let releasePrompt: (() => void) | undefined;
    const { dir, store, engine } = await setup({
      isClosing: () => closing,
      breakerPolicy: { maxConsecutiveFailures: 1, maxWindowSpendUsd: 0, maxTriggersPerWindow: 0, cooldownMs: 10_000 },
      runPromptJob: () =>
        new Promise((_resolve, reject) => {
          releasePrompt = () => reject(Object.assign(new Error("shutdown"), { costUsd: 1.5 }));
        }),
    });
    const actor = engine.upsertActor({
      name: "shutdown-actor",
      cwd: dir,
      definition: { instructions: "x", topics: ["factory.job.*"] },
    });
    const j1 = engine.enqueueJob({ prompt: "inflight", cwd: dir, maxAttempts: 1 });
    const j2 = engine.enqueueJob({ prompt: "dep", cwd: dir, dependsOn: [j1.id] });
    const stepping = engine.stepOnce();
    await vi.waitFor(() => expect(engine.getJob(j1.id)?.status).toBe("Running"));
    store.updateJobCheckpoint(j1.id, {
      version: 1,
      resumable: false,
      attempt: 0,
      stage: "initial_turn_done",
      conversationId: `job:${j1.id}`,
      updatedAt: 10,
    });

    closing = true;
    const stopping = engine.stop();
    releasePrompt?.();
    await Promise.all([stopping, stepping]);

    expect(engine.getJob(j1.id)?.status).toBe("Running");
    expect(engine.getJob(j2.id)?.status).toBe("WaitingDeps");
    expect(engine.listBreakers()).toEqual([]);
    expect(engine.listEvents({ topic: "factory.job.*" })).toEqual([]);
    expect(engine.getActor(actor.id)?.status).toBe("idle");

    const { requeued } = store.requeueInflightForShutdown(20);
    expect(requeued).toBe(1);
    const restored = store.getJob(j1.id);
    expect(restored?.status).toBe("Queued");
    expect(restored?.attempts).toBe(0);
    expect(restored?.error).toBeUndefined();
    expect(restored?.checkpoint?.resumable).toBe(true);
    expect(restored?.checkpoint?.recoveredAt).toBe(20);
  });

  it("emits onDecisionChanged from DaemonShard once per raise and clears listeners on close", async () => {
    const root = makeTempDir("pf-shard-decision-");
    const repoDir = path.join(root, "repo");
    const meshRoot = path.join(repoDir, ".pi", "fabric", "mesh");
    fs.mkdirSync(repoDir, { recursive: true });
    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "fast", reasoning: false, input: ["text"] }],
      tokensPerSecond: 10_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall("raise_remote_decision", {})], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("raised"),
    ]);
    const seen: Array<{ change: string; id: string; cwd: string; meshRoot: string }> = [];

    const shard = await DaemonShard.open({
      shardId: 0,
      dbPath: path.join(root, "shard.sqlite"),
      agentDir: path.join(root, "agent"),
      defaultCwd: repoDir,
      models,
      listModels: () => [],
      defaultModel: () => ({ provider: "offline", modelId: "fast" }),
      loadPiExtensions: false,
      piExtensionFactories: [
        {
          name: "inline-decision-factory",
          factory: (pi) => {
            pi.registerTool({
              name: "raise_remote_decision",
              label: "Raise Remote Decision",
              description: "Raises a decision via pi.events",
              parameters: { type: "object", properties: {} } as never,
              execute: async (_id, _params, _signal, _onUpdate, ctx) => {
                let raisedId = "";
                const ac = new AbortController();
                pi.events.emit(FABRIC_DECISION_REQUEST_EVENT, {
                  context: ctx,
                  question: { title: "Confirm remote", input: "text" },
                  signal: ac.signal,
                  onRaised: (id: string) => {
                    raisedId = id;
                    ac.abort();
                  },
                  respond: () => {},
                });
                await vi.waitFor(() => expect(raisedId).toBeTruthy());
                return { content: [{ type: "text", text: raisedId }], details: {} };
              },
            });
          },
        },
      ],
      bridge: {
        spawnAgent: async () => {
          throw new Error("unused");
        },
        waitAgent: async () => {
          throw new Error("unused");
        },
        listAgents: async () => [],
        steerAgent: async () => {},
        followUpAgent: async () => {},
        stopAgent: async () => {},
        onConversationUpdated: () => {},
        onApprovalRequested: () => {},
        onUiEffect: () => {},
        requestUiPrompt: async () => ({ cancelled: true }),
        onSubmissionSettled: () => {},
        onDecisionChanged: (info) => {
          seen.push({ change: info.change, id: info.record.id, cwd: info.cwd, meshRoot: info.meshRoot });
        },
      },
    });
    cleanups.push(() => shard.close());

    await shard.createConversation({
      id: "conv-decision",
      kind: "session",
      name: "conv-decision",
      cwd: repoDir,
      meshRoot,
      fullCodeMode: false,
      tools: ["raise_remote_decision"],
    });
    await shard.submit({ conversationId: "conv-decision", content: "raise decision" });
    await vi.waitFor(() => expect(seen.some((e) => e.change === "raised")).toBe(true));
    expect(seen[0]).toMatchObject({ change: "raised", cwd: repoDir, meshRoot });

    const countBeforeClose = seen.length;
    await shard.close();
    const afterCloseStore = new DecisionStore(new MeshStore(meshRoot, 256 * 1024, 1_000), {
      id: "agent-after",
      name: "agent-after",
      kind: "agent",
    });
    await afterCloseStore.raise({ kind: "question", title: "After close", input: "text" });
    expect(seen.length).toBe(countBeforeClose);
  });
});
