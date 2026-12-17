import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonFactoryEngine } from "../src/daemon/factory-engine.js";
import { DaemonFactoryStore } from "../src/daemon/factory-store.js";
import { DaemonIndexDb } from "../src/daemon/index-db.js";
import type {
  DaemonConversationSummary,
  DaemonConversationWorktreeMeta,
  DaemonWorktreeParkReason,
} from "../src/daemon/protocol.js";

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

function makeSummary(
  id: string,
  dir: string,
  overrides: Partial<DaemonConversationSummary> = {},
): DaemonConversationSummary {
  return {
    id,
    shardId: 0,
    durableId: `dur-${id}`,
    kind: "agent",
    name: `conv-${id}`,
    cwd: dir,
    status: "idle",
    fullCodeMode: true,
    turns: 0,
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeWorktree(
  dir: string,
  name: string,
  overrides: Partial<DaemonConversationWorktreeMeta> = {},
): DaemonConversationWorktreeMeta {
  const wtPath = path.join(dir, ".worktrees", name);
  return {
    gitRoot: dir,
    path: wtPath,
    cwd: wtPath,
    branch: `fabric/${name}`,
    baseRef: "main",
    backend: "git",
    ...overrides,
  };
}

describe("DaemonIndexDb worktree park metadata", () => {
  it("round-trips valid parkReason and parkedAt across reopen and ignores invalid values safely", async () => {
    const dir = makeTempDir("pf-index-park-");
    const dbPath = path.join(dir, "index.sqlite");
    const reasons: DaemonWorktreeParkReason[] = [
      "dirty_parent",
      "conflicts",
      "diverged",
      "post_merge_verify_failed",
    ];

    let db = await DaemonIndexDb.open(dbPath);
    reasons.forEach((parkReason, idx) => {
      const id = `park-${idx}`;
      db.upsert(
        makeSummary(id, dir, {
          status: "completed",
          updatedAt: 1_700_000_000_000 + idx,
          worktree: makeWorktree(dir, id, {
            parkReason,
            parkedAt: idx === 0 ? 0 : 1_700_000_100_000 + idx,
          }),
        }),
      );
    });
    db.upsert(
      makeSummary("invalid-raw", dir, {
        status: "failed",
        updatedAt: 1_700_000_000_010,
        worktree: makeWorktree(dir, "invalid-raw"),
      }),
    );
    db.close();

    // Inject invalid parkReason / parkedAt directly into SQLite to verify rowToSummary validation.
    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare("UPDATE conversations SET worktree_json = ? WHERE id = ?")
      .run(
        JSON.stringify({
          ...makeWorktree(dir, "invalid-raw"),
          parkReason: "bogus_reason",
          parkedAt: -42,
        }),
        "invalid-raw",
      );
    rawDb.close();

    db = await DaemonIndexDb.open(dbPath);
    cleanups.push(() => db.close());

    reasons.forEach((parkReason, idx) => {
      const got = db.get(`park-${idx}`);
      expect(got?.worktree?.parkReason).toBe(parkReason);
      expect(got?.worktree?.parkedAt).toBe(idx === 0 ? 0 : 1_700_000_100_000 + idx);
    });

    const invalid = db.get("invalid-raw");
    expect(invalid?.worktree).toBeDefined();
    expect(invalid?.worktree?.parkReason).toBeUndefined();
    expect("parkReason" in invalid!.worktree!).toBe(false);
    expect(invalid?.worktree?.parkedAt).toBeUndefined();
    expect("parkedAt" in invalid!.worktree!).toBe(false);

    // Non-integer parkedAt is also dropped safely.
    db.setWorktree(
      "invalid-raw",
      {
        ...makeWorktree(dir, "invalid-raw"),
        parkReason: "conflicts",
        parkedAt: 1234.5,
      },
      { preserveUpdatedAt: true },
    );
    const floatParked = db.get("invalid-raw");
    expect(floatParked?.worktree?.parkReason).toBe("conflicts");
    expect(floatParked?.worktree?.parkedAt).toBeUndefined();
    expect("parkedAt" in floatParked!.worktree!).toBe(false);
  });

  it("listWithWorktrees returns active and terminal worktrees while preserving listTerminalWithWorktrees", async () => {
    const dir = makeTempDir("pf-index-wt-list-");
    const db = await DaemonIndexDb.open(path.join(dir, "index.sqlite"));
    cleanups.push(() => db.close());

    db.upsert(
      makeSummary("active-wt", dir, {
        status: "running",
        updatedAt: 1_700_000_000_300,
        worktree: makeWorktree(dir, "active-wt"),
      }),
    );
    db.upsert(
      makeSummary("terminal-wt", dir, {
        status: "completed",
        updatedAt: 1_700_000_000_100,
        worktree: makeWorktree(dir, "terminal-wt", {
          parkReason: "dirty_parent",
          parkedAt: 1_700_000_000_150,
        }),
      }),
    );
    db.upsert(
      makeSummary("no-wt", dir, {
        status: "completed",
        updatedAt: 1_700_000_000_500,
      }),
    );

    const allWithWt = db.listWithWorktrees();
    expect(allWithWt.map((row) => row.id)).toEqual(["active-wt", "terminal-wt"]);
    expect(allWithWt[1]?.worktree?.parkReason).toBe("dirty_parent");

    const terminalWithWt = db.listTerminalWithWorktrees();
    expect(terminalWithWt.map((row) => row.id)).toEqual(["terminal-wt"]);

    db.upsert(
      makeSummary("idle-parked-wt", dir, {
        kind: "session",
        status: "idle",
        updatedAt: 1_700_000_000_050,
        worktree: makeWorktree(dir, "idle-parked-wt", {
          parkReason: "conflicts",
          parkedAt: 1_700_000_000_060,
        }),
      }),
    );
    const gcTargets = db.listWorktreesForGc({ maxAgeMs: 1_000, now: 1_700_000_002_000 });
    expect(gcTargets.map((row) => row.id)).toEqual(["idle-parked-wt", "terminal-wt"]);

    db.upsert(
      makeSummary("running-parked-wt", dir, {
        kind: "session",
        status: "running",
        updatedAt: 1_700_000_000_040,
        worktree: makeWorktree(dir, "running-parked-wt", {
          parkReason: "conflicts",
          parkedAt: 1_700_000_000_045,
        }),
      }),
    );
    expect(
      db.listWorktreesForGc({ maxAgeMs: 1_000, now: 1_700_000_002_000 }).map((row) => row.id),
    ).toEqual(["idle-parked-wt", "terminal-wt"]);

    db.upsert(
      makeSummary("old-agent-with-wt", dir, {
        kind: "agent",
        status: "completed",
        updatedAt: 1_700_000_000_010,
        worktree: makeWorktree(dir, "old-agent-with-wt"),
      }),
    );
    expect(db.countPrunableTerminal({ maxAgeMs: 1_000, now: 1_700_000_002_000 })).toBe(1);
    expect(db.pruneTerminal({ maxAgeMs: 1_000, now: 1_700_000_002_000 })).toBe(1);
    expect(db.get("old-agent-with-wt")).toBeDefined();
    db.setWorktree("old-agent-with-wt", null, { preserveUpdatedAt: true });
    expect(db.pruneTerminal({ maxAgeMs: 1_000, now: 1_700_000_002_000 })).toBe(1);
    expect(db.get("old-agent-with-wt")).toBeUndefined();
  });
});

describe("DaemonFactoryEngine RSS backpressure and auto-GC", () => {
  it("pauses job claims on RSS >= limit, emits transition events, runs cooldown-bounded auto-GC, and resumes below limit", async () => {
    const dir = makeTempDir("pf-engine-rss-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_000_000_000;
    let currentRss = 1_500;
    let throwOnProbe = false;
    let throwOnGc = false;
    let gcCalls = 0;
    const executedPrompts: string[] = [];
    const transitions: Array<{ active: boolean; rssBytes: number; limitBytes: number }> = [];

    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      maxRssBytes: 1_000,
      measureRssBytes: async () => {
        if (throwOnProbe) throw new Error("probe unavailable");
        return currentRss;
      },
      onRssBackpressureChanged: (ev) => transitions.push(ev),
      runAutoGc: async () => {
        gcCalls += 1;
        if (throwOnGc) throw new Error("gc failed");
      },
      runPromptJob: async (job) => {
        executedPrompts.push(String(job.payload.prompt ?? ""));
        return { result: { ok: true } };
      },
      runActorTurn: async () => ({ result: { ok: true } }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    // Initial status before any tick reports configured limit and inactive backpressure.
    expect(engine.status().rssBytes).toBeUndefined();
    expect(engine.status().rssLimitBytes).toBe(1_000);
    expect(engine.status().rssBackpressure).toBe(false);

    // Enqueue a queued job, a scheduled job due at clock, and a RetryWait dependency chain.
    const queuedJob = engine.enqueueJob({ prompt: "queued-work", cwd: dir });
    engine.upsertSchedule({
      name: "due-sched",
      kind: "once",
      runAt: clock + 10_000,
      payload: { prompt: "sched-work" },
      cwd: dir,
    });

    // Tick 1: RSS 1500 >= 1000 -> throttled, pauses claims, transitions false->true, triggers auto-GC.
    await engine.stepOnce();
    expect(executedPrompts).toEqual([]);
    expect(engine.getJob(queuedJob.id)?.status).toBe("Queued");
    expect(engine.listJobs({ status: "Queued" }).length).toBe(1);
    expect(transitions).toEqual([{ active: true, rssBytes: 1_500, limitBytes: 1_000 }]);
    expect(engine.status().rssBytes).toBe(1_500);
    expect(engine.status().rssBackpressure).toBe(true);
    expect(gcCalls).toBe(1);

    // Tick 2 at +10s (within 60s pressure cooldown), exact boundary RSS === 1000: due schedule still enqueues, claims stay paused, no duplicate transition or GC.
    clock += 10_000;
    currentRss = 1_000;
    await engine.stepOnce();
    expect(executedPrompts).toEqual([]);
    expect(engine.listJobs({ status: "Queued" }).length).toBe(2);
    expect(transitions).toHaveLength(1);
    expect(gcCalls).toBe(1);
    expect(engine.status().rssBytes).toBe(1_000);
    expect(engine.status().rssBackpressure).toBe(true);

    // Probe error while throttled preserves backpressure safely without crashing.
    clock += 10_000;
    throwOnProbe = true;
    await engine.stepOnce();
    expect(executedPrompts).toEqual([]);
    expect(engine.status().rssBackpressure).toBe(true);
    throwOnProbe = false;

    // Tick 4 at +60s from first GC: cooldown elapsed, auto-GC runs again (even if it throws, tick stays healthy).
    clock += 40_000;
    currentRss = 1_200;
    throwOnGc = true;
    await engine.stepOnce();
    expect(gcCalls).toBe(2);
    expect(executedPrompts).toEqual([]);
    throwOnGc = false;

    // Tick 5: RSS drops below 1000 -> transition true->false, claims resume and execute queued jobs.
    clock += 5_000;
    currentRss = 800;
    await engine.stepOnce();
    expect(transitions).toEqual([
      { active: true, rssBytes: 1_500, limitBytes: 1_000 },
      { active: false, rssBytes: 800, limitBytes: 1_000 },
    ]);
    expect(engine.status().rssBytes).toBe(800);
    expect(engine.status().rssBackpressure).toBe(false);
    expect(executedPrompts.sort()).toEqual(["queued-work", "sched-work"]);
  });

  it("runs periodic autoGcIntervalMs on cadence without overlapping concurrent runs", async () => {
    const dir = makeTempDir("pf-engine-autogc-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    let clock = 1_700_000_000_000;
    let gcCalls = 0;
    let releaseGc: (() => void) | undefined;

    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      autoGcIntervalMs: 5_000,
      runAutoGc: async () => {
        gcCalls += 1;
        await new Promise<void>((resolve) => {
          releaseGc = resolve;
        });
      },
      runPromptJob: async () => ({ result: { ok: true } }),
      runActorTurn: async () => ({ result: { ok: true } }),
    });
    engine.start();
    cleanups.push(() => {
      releaseGc?.();
      return engine.stop();
    });

    // Disabled RSS limit omits rssLimitBytes and rssBackpressure from status().
    expect(engine.status().rssLimitBytes).toBeUndefined();
    expect(engine.status().rssBackpressure).toBeUndefined();

    // First tick kicks off periodic GC and holds it in-flight.
    await engine.stepOnce();
    expect(gcCalls).toBe(1);

    // Advancing clock beyond autoGcIntervalMs while still in-flight must NOT overlap.
    clock += 10_000;
    await engine.stepOnce();
    expect(gcCalls).toBe(1);

    // Finish first GC run; elapsed interval triggers the second run on next tick.
    releaseGc?.();
    await new Promise((r) => setTimeout(r, 10));
    await engine.stepOnce();
    expect(gcCalls).toBe(2);

    // Subsequent run respects exact autoGcIntervalMs boundary after the second run.
    releaseGc?.();
    await new Promise((r) => setTimeout(r, 10));

    clock += 4_999;
    await engine.stepOnce();
    expect(gcCalls).toBe(2);

    clock += 1;
    await engine.stepOnce();
    expect(gcCalls).toBe(3);

    // stop() waits for any still-in-flight auto-GC task before resolving.
    let stopResolved = false;
    const stopPromise = engine.stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(stopResolved).toBe(false);
    releaseGc?.();
    await stopPromise;
    expect(stopResolved).toBe(true);
  });

  it("does not let startup periodic GC cooldown block immediate RSS pressure GC", async () => {
    const dir = makeTempDir("pf-engine-gc-sep-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    cleanups.push(() => store.close());

    const clock = 1_700_000_000_000;
    let currentRss = 500;
    let gcCalls = 0;
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      now: () => clock,
      disableTimers: true,
      maxRssBytes: 1_000,
      autoGcIntervalMs: 3_600_000,
      measureRssBytes: () => currentRss,
      runAutoGc: async () => {
        gcCalls += 1;
      },
      runPromptJob: async () => ({ result: { ok: true } }),
      runActorTurn: async () => ({ result: { ok: true } }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    await engine.stepOnce();
    expect(gcCalls).toBe(1);

    currentRss = 1_200;
    await engine.stepOnce();
    expect(gcCalls).toBe(2);
  });
});
