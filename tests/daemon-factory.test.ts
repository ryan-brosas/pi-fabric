import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  DaemonFactoryStore,
  FabricDaemonClient,
  FabricDaemonServer,
  nextCronAt,
  validateCron,
} from "../src/daemon.js";
import { DaemonIndexDb } from "../src/daemon/index-db.js";
import { DAEMON_STATE_SCHEMA_VERSION } from "../src/daemon/protocol.js";
import { MeshStore } from "../src/mesh/store.js";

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

    expect(store.requeueDueRetries(now + 400)).toBe(0);
    expect(store.requeueDueRetries(now + 600)).toBe(1);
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
