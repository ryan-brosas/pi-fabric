import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorktreeManager, type WorktreeLease } from "../src/agents/worktree-manager.js";
import { DaemonFactoryEngine, DaemonFactoryStore } from "../src/daemon.js";
import type { DaemonFactoryBreakerLimits, DaemonFactoryBreakerState, DaemonFactoryJob } from "../src/daemon/protocol.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function shuffle<T>(rng: () => number, items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

function assertInvariant(condition: unknown, seed: number, step: number, message: string): asserts condition {
  if (!condition) {
    throw new Error(`[seed=${seed} step=${step}] ${message}`);
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function nodeCheckGate(cwd: string): { ok: boolean; output: string } {
  try {
    const stdout = execFileSync("node", ["gate.mjs"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: stdout };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: `${err.stdout ?? ""}${err.stderr ?? ""}${err.message ?? ""}` };
  }
}

function listMergeGateTmpDirs(): Set<string> {
  return new Set(fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith("pf-merge-gate-")));
}

function parseGitWorktreePaths(root: string): string[] {
  const raw = git(root, "worktree", "list", "--porcelain");
  const paths: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      paths.push(line.slice("worktree ".length).trim());
    }
  }
  return paths;
}

interface SimOutcomeSpec {
  mode: "pass" | "transient_fail" | "always_fail";
  costUsd: number;
}

describe("Deterministic simulation harness", () => {
  it("preserves factory invariants across 5 seeds x 80 virtual ticks with schedules, mesh storms, pools, breakers, and crashes", async () => {
    const seeds = [104729, 224737, 350377, 479909, 611953];
    const ticksPerSeed = 80;
    const globalPolicy: Required<DaemonFactoryBreakerLimits> = {
      maxConsecutiveFailures: 3,
      maxWindowSpendUsd: 3.5,
      spendWindowMs: 60_000,
      maxTriggersPerWindow: 12,
      triggerWindowMs: 45_000,
      cooldownMs: 8_000,
    };
    let totalCronJobs = 0;
    let totalMeshJobs = 0;
    let totalRetryWaits = 0;
    let totalDeadLetters = 0;
    let totalSpendBlocks = 0;
    let totalHalfOpenProbes = 0;

    for (const seed of seeds) {
      const rng = mulberry32(seed);
      const dir = makeTempDir(`pf-sim-factory-${seed}-`);
      const dbPath = path.join(dir, "factory.sqlite");
      let store = await DaemonFactoryStore.open(dbPath);
      const maxConcurrent = 2 + (seed % 3);

      let clock = 1_700_000_000_000 + (seed % 10_000);
      let currentStep = 0;
      let latestEmittedPins = 0;
      let maxObservedConcurrent = 0;
      let sawHalfOpenProbe = false;
      let crashRecoveries = 0;
      let idempotencyHits = 0;
      let crashOnJobId: string | undefined;
      let notifyCrashEntered: (() => void) | undefined;

      const inFlightById = new Map<string, { pool: string }>();
      const inFlightPools = new Map<string, string>();
      const outcomeSpecs = new Map<string, SimOutcomeSpec>();
      const halfOpenProbeJobs = new Map<string, { openUntil: number; jobIds: Set<string> }>();

      const resolveSpec = (job: DaemonFactoryJob): SimOutcomeSpec => {
        const key = `${job.kind}:${String(job.payload.tag ?? job.idempotencyKey ?? job.id)}`;
        const existing = outcomeSpecs.get(key);
        if (existing) return existing;
        const roll = rng();
        const mode: SimOutcomeSpec["mode"] =
          roll < 0.55 ? "pass" : roll < 0.8 ? "transient_fail" : "always_fail";
        const costUsd = Number((0.15 + rng() * 0.95).toFixed(2));
        const spec = { mode, costUsd };
        outcomeSpecs.set(key, spec);
        return spec;
      };

      const createEngine = (activeStore: DaemonFactoryStore): DaemonFactoryEngine =>
        new DaemonFactoryEngine({
          store: activeStore,
          stateDir: dir,
          maxConcurrent,
          now: () => clock,
          disableTimers: true,
          breakerPolicy: globalPolicy,
          onPinsChanged: (pins) => {
            latestEmittedPins = pins;
          },
          runPromptJob: async (job) => {
            assertInvariant(
              job.pool === "default" || !inFlightPools.has(job.pool),
              seed,
              currentStep,
              `Pool mutual exclusion violated for ${job.pool} (existing=${inFlightPools.get(job.pool)}, incoming=${job.id})`,
            );
            inFlightById.set(job.id, { pool: job.pool });
            if (job.pool !== "default") inFlightPools.set(job.pool, job.id);
            maxObservedConcurrent = Math.max(maxObservedConcurrent, inFlightById.size);
            assertInvariant(
              inFlightById.size <= maxConcurrent,
              seed,
              currentStep,
              `Concurrency bound exceeded: ${inFlightById.size} > ${maxConcurrent}`,
            );

            if (crashOnJobId === job.id) {
              crashOnJobId = undefined;
              notifyCrashEntered?.();
              return new Promise<never>(() => {});
            }

            try {
              await Promise.resolve();
              await Promise.resolve();
              const spec = resolveSpec(job);
              const forcedMode = job.payload.forceMode as SimOutcomeSpec["mode"] | undefined;
              const mode = forcedMode ?? spec.mode;
              const costUsd = typeof job.payload.forceCostUsd === "number" ? job.payload.forceCostUsd : spec.costUsd;
              if (mode === "always_fail" || (mode === "transient_fail" && job.attempts === 0)) {
                const err = new Error(`sim-failure:${job.id}:attempt=${job.attempts}`) as Error & { costUsd?: number };
                err.costUsd = costUsd;
                throw err;
              }
              return { conversationId: `conv-${job.id}`, result: { ok: true }, costUsd };
            } finally {
              inFlightById.delete(job.id);
              if (job.pool !== "default") inFlightPools.delete(job.pool);
            }
          },
          runActorTurn: async (actor, job) => {
            assertInvariant(
              job.pool === "default" || !inFlightPools.has(job.pool),
              seed,
              currentStep,
              `Actor pool mutual exclusion violated for ${job.pool} (existing=${inFlightPools.get(job.pool)}, incoming=${job.id})`,
            );
            inFlightById.set(job.id, { pool: job.pool });
            if (job.pool !== "default") inFlightPools.set(job.pool, job.id);
            maxObservedConcurrent = Math.max(maxObservedConcurrent, inFlightById.size);
            assertInvariant(
              inFlightById.size <= maxConcurrent,
              seed,
              currentStep,
              `Concurrency bound exceeded in actor turn: ${inFlightById.size} > ${maxConcurrent}`,
            );

            try {
              await Promise.resolve();
              await Promise.resolve();
              const spec = resolveSpec(job);
              const forcedMode = job.payload.forceMode as SimOutcomeSpec["mode"] | undefined;
              const mode = forcedMode ?? spec.mode;
              const costUsd = typeof job.payload.forceCostUsd === "number" ? job.payload.forceCostUsd : spec.costUsd;
              if (mode === "always_fail" || (mode === "transient_fail" && job.attempts === 0)) {
                const err = new Error(`sim-actor-fail:${actor.id}:attempt=${job.attempts}`) as Error & { costUsd?: number };
                err.costUsd = costUsd;
                throw err;
              }
              return { conversationId: `conv-${actor.id}-${job.id}`, result: { actor: actor.id }, costUsd };
            } finally {
              inFlightById.delete(job.id);
              if (job.pool !== "default") inFlightPools.delete(job.pool);
            }
          },
        });

      let engine = createEngine(store);
      engine.start();

      const assertStoreInvariants = (step: number) => {
        const jobs = store.listJobs({ limit: 1_000 });
        assertInvariant(jobs.length < 1_000, seed, step, `Job count ${jobs.length} reached query limit`);

        const seenIdem = new Set<string>();
        let activeJobCount = 0;
        for (const job of jobs) {
          assertInvariant(
            job.attempts >= 0 && job.attempts <= job.maxAttempts,
            seed,
            step,
            `Job ${job.id} attempts (${job.attempts}) exceeded maxAttempts (${job.maxAttempts})`,
          );
          if (job.idempotencyKey !== undefined) {
            assertInvariant(
              !seenIdem.has(job.idempotencyKey),
              seed,
              step,
              `Duplicate idempotencyKey detected: ${job.idempotencyKey}`,
            );
            seenIdem.add(job.idempotencyKey);
          }
          if (
            job.status === "Queued" ||
            job.status === "Claimed" ||
            job.status === "Running" ||
            job.status === "RetryWait"
          ) {
            activeJobCount++;
          }
        }

        const enabledSchedules = store.listSchedules().filter((s) => s.enabled).length;
        const enabledActors = store.listActors().filter((a) => a.enabled).length;
        const expectedPins = activeJobCount + enabledSchedules + enabledActors;
        const actualPins = store.countFactoryPins();
        assertInvariant(
          actualPins === expectedPins,
          seed,
          step,
          `Pin mismatch: store.countFactoryPins()=${actualPins} !== expected=${expectedPins} (jobs=${activeJobCount}, schedules=${enabledSchedules}, actors=${enabledActors})`,
        );
        const snap = engine.status();
        assertInvariant(
          snap.pins === expectedPins,
          seed,
          step,
          `Status snapshot pins mismatch: ${snap.pins} !== ${expectedPins}`,
        );
        assertInvariant(
          latestEmittedPins === expectedPins,
          seed,
          step,
          `Latest onPinsChanged=${latestEmittedPins} !== expected=${expectedPins}`,
        );
      };

      const assertNoTriggerLeaks = (
        step: number,
        breakersBefore: readonly DaemonFactoryBreakerState[],
        globalSpendBefore: number,
        jobsBefore: ReadonlySet<string>,
      ) => {
        const jobsAfter = store.listJobs({ limit: 1_000 });
        const newAutomated = jobsAfter.filter((j) => !jobsBefore.has(j.id) && j.triggerSource !== undefined);

        if (globalSpendBefore >= globalPolicy.maxWindowSpendUsd) {
          totalSpendBlocks++;
          assertInvariant(
            newAutomated.length === 0,
            seed,
            step,
            `New automated triggers (${newAutomated.length}) entered while global spend ${globalSpendBefore} >= ${globalPolicy.maxWindowSpendUsd}`,
          );
        }

        for (const breaker of breakersBefore) {
          if (breaker.state === "open" && breaker.openUntil !== undefined && clock < breaker.openUntil) {
            const leaked =
              breaker.scopeKey === "global"
                ? newAutomated
                : newAutomated.filter((j) => j.triggerSource === breaker.scopeKey);
            assertInvariant(
              leaked.length === 0,
              seed,
              step,
              `Open breaker ${breaker.scopeKey} (openUntil=${breaker.openUntil}, clock=${clock}) leaked ${leaked.length} job(s)`,
            );
          }

          if (breaker.state === "half_open" && breaker.openUntil !== undefined && clock < breaker.openUntil) {
            const leaked =
              breaker.scopeKey === "global"
                ? newAutomated
                : newAutomated.filter((j) => j.triggerSource === breaker.scopeKey);
            assertInvariant(
              leaked.length === 0,
              seed,
              step,
              `Half-open breaker ${breaker.scopeKey} allowed ${leaked.length} extra probe(s) before settling`,
            );
          }
        }

        const breakersAfter = engine.listBreakers();
        for (const breaker of breakersAfter) {
          if (breaker.state === "half_open" && breaker.openUntil !== undefined) {
            sawHalfOpenProbe = true;
            let entry = halfOpenProbeJobs.get(breaker.scopeKey);
            if (!entry || clock >= entry.openUntil) {
              entry = { openUntil: breaker.openUntil, jobIds: new Set() };
              halfOpenProbeJobs.set(breaker.scopeKey, entry);
            }
            for (const job of newAutomated) {
              if (breaker.scopeKey === "global" || job.triggerSource === breaker.scopeKey) {
                entry.jobIds.add(job.id);
              }
            }
            assertInvariant(
              entry.jobIds.size <= 1,
              seed,
              step,
              `Half-open breaker ${breaker.scopeKey} admitted ${entry.jobIds.size} probe jobs within window before settling`,
            );
          } else {
            halfOpenProbeJobs.delete(breaker.scopeKey);
          }
        }
      };

      const cronSched = engine.upsertSchedule({
        name: "cron-minute",
        kind: "cron",
        cronExpr: "*/1 * * * *",
        pool: "cron-pool",
        maxAttempts: 2,
        payload: { prompt: "cron-work", tag: "cron" },
        cwd: dir,
        limits: { maxConsecutiveFailures: 2, cooldownMs: 10_000 },
      });
      engine.upsertSchedule({
        name: "interval-fast",
        kind: "interval",
        intervalMs: 2_500,
        pool: "default",
        maxAttempts: 2,
        payload: { prompt: "fast-work", tag: "fast" },
        cwd: dir,
        limits: { maxTriggersPerWindow: 5, triggerWindowMs: 20_000, cooldownMs: 8_000 },
      });
      engine.upsertSchedule({
        name: "interval-spend",
        kind: "interval",
        intervalMs: 4_000,
        pool: "spend-pool",
        maxAttempts: 1,
        payload: { prompt: "spend-work", tag: "spend" },
        cwd: dir,
        limits: { maxWindowSpendUsd: 2.0, spendWindowMs: 30_000, cooldownMs: 10_000 },
      });

      const actorA = engine.upsertActor({
        name: "sim-actor-a",
        cwd: dir,
        definition: {
          instructions: "Handle build events.",
          topics: ["build.*", "deploy.done"],
          limits: { maxTriggersPerWindow: 4, triggerWindowMs: 20_000, maxConsecutiveFailures: 2, cooldownMs: 8_000 },
        },
      });
      const actorB = engine.upsertActor({
        name: "sim-actor-b",
        cwd: dir,
        definition: {
          instructions: "Handle alert events.",
          topics: ["alert.*", "build.fail"],
          limits: { maxWindowSpendUsd: 2.5, spendWindowMs: 40_000, cooldownMs: 10_000 },
        },
      });

      const crashSteps = new Set([18, 43, 67]);
      let meshSeq = 0;

      try {
        for (let step = 1; step <= ticksPerSeed; step++) {
          currentStep = step;
          const activeHalfOpen = engine.listBreakers().some((b) => b.state === "half_open");
          const deltaMs = activeHalfOpen ? randInt(rng, 400, 1_500) : randInt(rng, 800, 12_000);
          clock += deltaMs;

          if (step === 25) {
            clock += 60_000;
            engine.upsertSchedule({
              id: cronSched.id,
              name: cronSched.name,
              kind: "cron",
              cronExpr: "*/1 * * * *",
              pool: "cron-pool",
              maxAttempts: 2,
              payload: { prompt: "cron-work", tag: "cron" },
              cwd: dir,
              limits: { maxConsecutiveFailures: 2, cooldownMs: 10_000 },
            });
          }

          if (step === 50) {
            for (const b of engine.listBreakers()) {
              if (b.state === "open") {
                engine.resetBreaker(b.scopeKey);
              }
            }
          }

          const preStormBreakers = engine.listBreakers();
          const preStormSpend = engine.status().rollingSpendUsd ?? 0;
          const preStormJobIds = new Set(store.listJobs({ limit: 1_000 }).map((j) => j.id));

          if (rng() < 0.65) {
            const burstCount = randInt(rng, 2, 6);
            const topics = ["build.start", "build.fail", "deploy.done", "alert.cpu", "unrelated.noise"];
            for (let i = 0; i < burstCount; i++) {
              const dupLast = meshSeq > 0 && rng() < 0.15;
              const seq = dupLast ? meshSeq : ++meshSeq;
              const topic = topics[randInt(rng, 0, topics.length - 1)]!;
              engine.processMeshEvent({
                id: `ev-${seed}-${seq}`,
                sequence: seq,
                kind: "message",
                createdAt: clock,
                topic,
                from: { id: "sim:emitter", name: "emitter", kind: "main" },
                text: `event-${seq}`,
              });
            }
          }

          assertNoTriggerLeaks(step, preStormBreakers, preStormSpend, preStormJobIds);
          assertStoreInvariants(step);

          if (rng() < 0.5) {
            const key = `idem-${seed}-${randInt(rng, 1, 12)}`;
            const beforeCount = store.listJobs({ limit: 1_000 }).length;
            const j1 = engine.enqueueJob({
              prompt: `manual-${step}`,
              idempotencyKey: key,
              maxAttempts: 2,
              pool: rng() < 0.4 ? `actor:${actorA.id}` : "default",
              payload: { tag: `manual-${step % 7}` },
              cwd: dir,
            });
            const j2 = engine.enqueueJob({
              prompt: `manual-dup-${step}`,
              idempotencyKey: key,
              maxAttempts: 2,
              pool: j1.pool,
              payload: { tag: `manual-${step % 7}` },
              cwd: dir,
            });
            assertInvariant(j1.id === j2.id, seed, step, `Idempotent enqueue created two jobs: ${j1.id} !== ${j2.id}`);
            if (store.listJobs({ limit: 1_000 }).length === beforeCount) {
              idempotencyHits++;
            }
          }

          if (rng() < 0.4) {
            engine.tellActor(actorA.id, `direct-a-${step}`, { step });
            engine.tellActor(actorB.id, `direct-b-${step}`, { step });
          }

          if (crashSteps.has(step)) {
            const crashJob = engine.enqueueJob({
              prompt: `crash-inflight-${step}`,
              maxAttempts: 2,
              pool: "crash-pool",
              priority: 100,
              cwd: dir,
            });
            engine.enqueueJob({
              prompt: `queued-during-crash-${step}`,
              maxAttempts: 2,
              pool: "default",
              priority: -10,
              cwd: dir,
            });

            let resolveEntered!: () => void;
            const enteredPromise = new Promise<void>((resolve) => {
              resolveEntered = resolve;
            });
            crashOnJobId = crashJob.id;
            notifyCrashEntered = resolveEntered;

            const preCrashStep = engine.stepOnce();
            preCrashStep.catch(() => {});
            await enteredPromise;

            assertInvariant(
              store.getJob(crashJob.id)?.status === "Running",
              seed,
              step,
              `Expected crash job ${crashJob.id} to be Running before crash`,
            );

            store.claimNextDueJobs(1, clock);
            inFlightById.clear();
            inFlightPools.clear();
            store.close();

            clock += 250;
            store = await DaemonFactoryStore.open(dbPath);
            engine = createEngine(store);
            engine.start();
            crashRecoveries++;

            const stuckClaimed = store.listJobs({ status: "Claimed", limit: 1_000 });
            const stuckRunning = store.listJobs({ status: "Running", limit: 1_000 });
            assertInvariant(
              stuckClaimed.length === 0 && stuckRunning.length === 0,
              seed,
              step,
              `Found stuck inflight jobs after start() recovery: Claimed=${stuckClaimed.length}, Running=${stuckRunning.length}`,
            );
            const recoveredJob = store.getJob(crashJob.id);
            assertInvariant(
              recoveredJob?.status === "RetryWait" || recoveredJob?.status === "DeadLetter",
              seed,
              step,
              `Crashed job ${crashJob.id} had unexpected status ${recoveredJob?.status} after recovery`,
            );
            assertStoreInvariants(step);
            continue;
          }

          if (step === 60) {
            const targetBreaker = engine.listBreakers().find((b) => b.scopeKey === `schedule:${cronSched.id}`);
            if (targetBreaker?.state === "open" && targetBreaker.openUntil !== undefined) {
              clock = Math.max(clock, targetBreaker.openUntil + 1);
            }
          }

          const preStepBreakers = engine.listBreakers();
          const preStepSpend = engine.status().rollingSpendUsd ?? 0;
          const preStepJobIds = new Set(store.listJobs({ limit: 1_000 }).map((j) => j.id));
          await engine.stepOnce();
          assertNoTriggerLeaks(step, preStepBreakers, preStepSpend, preStepJobIds);
          assertStoreInvariants(step);

          for (const job of store.listJobs({ limit: 1_000 })) {
            if (job.status === "RetryWait") totalRetryWaits++;
          }
        }

        const finalJobs = store.listJobs({ limit: 1_000 });
        totalCronJobs += finalJobs.filter((j) => j.triggerSource === `schedule:${cronSched.id}`).length;
        totalMeshJobs += finalJobs.filter((j) => j.triggerSource?.startsWith("mesh:")).length;
        totalDeadLetters += finalJobs.filter((j) => j.status === "DeadLetter").length;
        if (sawHalfOpenProbe) totalHalfOpenProbes++;

        const holdGate = { resolve: undefined as (() => void) | undefined };
        const probeStorePath = path.join(dir, "probe-check.sqlite");
        const probeStore = await DaemonFactoryStore.open(probeStorePath);
        cleanups.push(() => probeStore.close());
        let probeClock = 1_700_500_000_000;
        let probeRuns = 0;
        let holdProbe = false;
        const probeEngine = new DaemonFactoryEngine({
          store: probeStore,
          stateDir: dir,
          now: () => probeClock,
          disableTimers: true,
          breakerPolicy: {
            maxConsecutiveFailures: 2,
            maxWindowSpendUsd: 0,
            maxTriggersPerWindow: 0,
            cooldownMs: 5_000,
          },
          runPromptJob: async () => {
            probeRuns++;
            if (holdProbe) {
              await new Promise<void>((resolve) => {
                holdGate.resolve = resolve;
              });
            }
            throw new Error("probe-check-fail");
          },
          runActorTurn: async () => ({ result: { ok: true } }),
        });
        probeEngine.start();
        cleanups.push(() => probeEngine.stop());

        const sProbe = probeEngine.upsertSchedule({
          name: "half-open-guard",
          kind: "interval",
          intervalMs: 1_000,
          maxAttempts: 1,
          payload: { prompt: "probe" },
          cwd: dir,
        });
        for (let i = 0; i < 2; i++) {
          probeClock += 1_000;
          await probeEngine.stepOnce();
        }
        const openB = probeEngine.listBreakers().find((b) => b.scopeKey === `schedule:${sProbe.id}`);
        assertInvariant(openB?.state === "open", seed, ticksPerSeed, "Expected probe schedule breaker open");

        probeClock += 5_500;
        holdProbe = true;
        const inFlightProbe = probeEngine.stepOnce();
        while (!holdGate.resolve) {
          await Promise.resolve();
        }
        assertInvariant(probeRuns === 3, seed, ticksPerSeed, `Expected 1 half-open probe run, got ${probeRuns}`);
        probeClock += 1_000;
        await probeEngine.stepOnce();
        assertInvariant(probeRuns === 3, seed, ticksPerSeed, `Concurrent tick leaked extra probe (${probeRuns})`);
        holdGate.resolve!();
        await inFlightProbe;

        expect(maxObservedConcurrent).toBeGreaterThanOrEqual(2);
        expect(crashRecoveries).toBe(crashSteps.size);
        expect(idempotencyHits).toBeGreaterThan(0);
      } finally {
        await engine.stop();
        store.close();
      }
    }

    expect(totalCronJobs).toBeGreaterThan(0);
    expect(totalMeshJobs).toBeGreaterThan(0);
    expect(totalRetryWaits).toBeGreaterThan(0);
    expect(totalDeadLetters).toBeGreaterThan(0);
    expect(totalSpendBlocks).toBeGreaterThan(0);
    expect(totalHalfOpenProbes).toBeGreaterThan(0);
  });

  it("verifies worktree merges speculatively across 3 seeds without advancing main to invalid states or leaking dirs", async () => {
    const seeds = [1337, 4242, 9001];
    const isolatedTmp = makeTempDir("pf-sim-tmpdir-");
    const prevTmpEnv = {
      TMPDIR: process.env.TMPDIR,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
    };
    process.env.TMPDIR = isolatedTmp;
    process.env.TMP = isolatedTmp;
    process.env.TEMP = isolatedTmp;
    try {
      for (const seed of seeds) {
      const rng = mulberry32(seed);
      const root = makeTempDir(`pf-sim-wt-${seed}-`);
      git(root, "init", "-b", "main", "-q");
      git(root, "config", "user.name", "Sim Root");
      git(root, "config", "user.email", "sim@example.invalid");

      fs.writeFileSync(path.join(root, "mod_a.mjs"), "export const a = 1;\n");
      fs.writeFileSync(path.join(root, "mod_b.mjs"), "export const b = 1;\n");
      fs.writeFileSync(path.join(root, "mod_c.mjs"), "export const c = 1;\n");
      fs.writeFileSync(path.join(root, "shared.mjs"), 'export const shared = "base";\n');
      fs.writeFileSync(path.join(root, "dirty_target.txt"), "clean\n");
      fs.writeFileSync(
        path.join(root, "gate.mjs"),
        [
          'import { a } from "./mod_a.mjs";',
          'import { b } from "./mod_b.mjs";',
          'import { c } from "./mod_c.mjs";',
          'import { shared } from "./shared.mjs";',
          "if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c)) process.exit(1);",
          "if (a + b + c > 10) {",
          '  console.error(`semantic violation: ${a}+${b}+${c}=${a + b + c}`);',
          "  process.exit(1);",
          "}",
          'if (typeof shared !== "string" || shared.length === 0) process.exit(1);',
          "",
        ].join("\n"),
      );
      git(root, "add", ".");
      git(root, "commit", "-qm", "initial main");

      const initGate = nodeCheckGate(root);
      assertInvariant(initGate.ok, seed, 0, `Initial main failed gate.mjs: ${initGate.output}`);

      const manager = new WorktreeManager();
      const createdIds: string[] = [];
      cleanups.push(async () => {
        for (const id of createdIds) {
          await manager.cleanup(id, true).catch(() => undefined);
        }
      });

      const createCommittedWorktree = async (
        id: string,
        name: string,
        edits: Record<string, string>,
        commitMsg: string,
      ): Promise<{ id: string; lease: WorktreeLease; commitSha: string }> => {
        const lease = await manager.create(id, root, name);
        createdIds.push(id);
        git(lease.path, "config", "user.name", name);
        git(lease.path, "config", "user.email", `${name}@example.invalid`);
        for (const [rel, content] of Object.entries(edits)) {
          fs.writeFileSync(path.join(lease.path, rel), content);
        }
        const { sha } = await manager.commitAll(id, { message: commitMsg });
        assertInvariant(Boolean(sha), seed, 1, `Expected commit sha for ${id}`);
        return { id, lease, commitSha: sha! };
      };

      const wCleanA = await createCommittedWorktree(
        `sim-${seed}-cleana`,
        "clean-a",
        { "mod_a.mjs": "export const a = 4;\n" },
        "feat: set a=4",
      );
      const wCleanC = await createCommittedWorktree(
        `sim-${seed}-cleanc`,
        "clean-c",
        { "mod_c.mjs": "export const c = 2;\n" },
        "feat: set c=2",
      );
      const wSemB = await createCommittedWorktree(
        `sim-${seed}-semb`,
        "semantic-b",
        { "mod_b.mjs": "export const b = 6;\n" },
        "feat: set b=6",
      );
      const wConf1 = await createCommittedWorktree(
        `sim-${seed}-conf1`,
        "conflict-1",
        { "shared.mjs": 'export const shared = "worker-1";\n' },
        "feat: shared worker-1",
      );
      const wConf2 = await createCommittedWorktree(
        `sim-${seed}-conf2`,
        "conflict-2",
        { "shared.mjs": 'export const shared = "worker-2";\n' },
        "feat: shared worker-2",
      );

      const wave1Workers = shuffle(rng, [wCleanA, wCleanC, wSemB, wConf1, wConf2]);
      const gateDirsBeforeWave1 = listMergeGateTmpDirs();

      const wave1Results = await Promise.all(
        wave1Workers.map((w) =>
          manager.merge(w.id, {
            onlyWhenBaseMoved: true,
            verify: { command: "node gate.mjs", sandbox: "auto", allowNetwork: false },
            cleanup: true,
            deleteBranch: true,
          }),
        ),
      );

      const wave1Gate = nodeCheckGate(root);
      assertInvariant(wave1Gate.ok, seed, 1, `Wave 1 left main failing gate.mjs: ${wave1Gate.output}`);

      const leakedTmpWave1 = [...listMergeGateTmpDirs()].filter((d) => !gateDirsBeforeWave1.has(d));
      assertInvariant(
        leakedTmpWave1.length === 0,
        seed,
        1,
        `Wave 1 leaked pf-merge-gate dirs: ${leakedTmpWave1.join(", ")}`,
      );
      const wtListWave1 = parseGitWorktreePaths(root);
      assertInvariant(
        !wtListWave1.some((p) => p.includes("pf-merge-gate-")),
        seed,
        1,
        `Wave 1 leaked trial worktree in git worktree list: ${wtListWave1.join(", ")}`,
      );

      const semanticParked = wave1Results.filter((r) => r.parkReason === "post_merge_verify_failed");
      const conflictParked = wave1Results.filter((r) => r.parkReason === "conflicts");
      assertInvariant(
        semanticParked.length === 1,
        seed,
        1,
        `Expected exactly 1 semantic conflict park in Wave 1, got ${semanticParked.length}`,
      );
      assertInvariant(
        conflictParked.length === 1,
        seed,
        1,
        `Expected exactly 1 textual conflict park in Wave 1, got ${conflictParked.length}`,
      );

      for (const parked of [...semanticParked, ...conflictParked]) {
        const worker = wave1Workers.find((w) => w.lease.branch === parked.branch)!;
        assertInvariant(
          fs.existsSync(worker.lease.path),
          seed,
          1,
          `Parked worktree ${worker.lease.path} was deleted`,
        );
        const branchHead = git(root, "rev-parse", "--verify", `refs/heads/${worker.lease.branch}`).trim();
        assertInvariant(
          branchHead === worker.commitSha,
          seed,
          1,
          `Parked branch ${worker.lease.branch} commit mismatch: ${branchHead} !== ${worker.commitSha}`,
        );
      }

      const wDirty1 = await createCommittedWorktree(
        `sim-${seed}-dirty1`,
        "dirty-1",
        { [`extra_${seed}_1.txt`]: "wave2-a\n" },
        "feat: extra 1",
      );
      const wDirty2Id = `sim-${seed}-dirty2`;
      const wDirty2 = await manager.create(wDirty2Id, root, "dirty-2");
      createdIds.push(wDirty2Id);
      git(wDirty2.path, "config", "user.name", "dirty-2");
      git(wDirty2.path, "config", "user.email", "dirty-2@example.invalid");
      fs.writeFileSync(path.join(wDirty2.path, `extra_${seed}_2.txt`), "wave2-b\n");

      const dirtyContent = `uncommitted-parent-edit-${seed}\n`;
      fs.writeFileSync(path.join(root, "dirty_target.txt"), dirtyContent);
      const headBeforeWave2 = git(root, "rev-parse", "HEAD").trim();
      const gateDirsBeforeWave2 = listMergeGateTmpDirs();

      const wave2Results = await Promise.all(
        shuffle(rng, [wDirty1.id, wDirty2Id]).map((id) =>
          manager.merge(id, {
            autoCommit: true,
            parkOnDirtyParent: true,
            onlyWhenBaseMoved: true,
            verify: { command: "node gate.mjs", sandbox: "auto", allowNetwork: false },
            cleanup: true,
            deleteBranch: true,
          }),
        ),
      );

      assertInvariant(
        wave2Results.every((r) => !r.merged && r.parked && r.parkReason === "dirty_parent"),
        seed,
        2,
        `Expected all Wave 2 merges to park with dirty_parent, got ${JSON.stringify(wave2Results)}`,
      );
      assertInvariant(
        git(root, "rev-parse", "HEAD").trim() === headBeforeWave2,
        seed,
        2,
        "Wave 2 moved main HEAD while parent was dirty",
      );
      assertInvariant(
        fs.readFileSync(path.join(root, "dirty_target.txt"), "utf8") === dirtyContent,
        seed,
        2,
        "Wave 2 overwrote dirty parent tracked file",
      );
      const leakedTmpWave2 = [...listMergeGateTmpDirs()].filter((d) => !gateDirsBeforeWave2.has(d));
      assertInvariant(
        leakedTmpWave2.length === 0,
        seed,
        2,
        `Wave 2 leaked pf-merge-gate dirs: ${leakedTmpWave2.join(", ")}`,
      );
      assertInvariant(
        nodeCheckGate(root).ok,
        seed,
        2,
        "Wave 2 failed gate.mjs on main",
      );

      const dirty2Lease = manager.get(wDirty2Id)!;
      assertInvariant(
        fs.existsSync(dirty2Lease.path) &&
          Boolean(git(root, "rev-parse", "--verify", `refs/heads/${dirty2Lease.branch}`).trim()),
        seed,
        2,
        "Auto-committed dirty_parent worktree lost its branch or path",
      );

      git(root, "checkout", "--", "dirty_target.txt");
      const gateDirsBeforeWave3 = listMergeGateTmpDirs();
      const wave3Results = await Promise.all(
        shuffle(rng, [wDirty1.id, wDirty2Id]).map((id) =>
          manager.merge(id, {
            onlyWhenBaseMoved: true,
            verify: { command: "node gate.mjs", sandbox: "auto", allowNetwork: false },
            cleanup: true,
            deleteBranch: true,
          }),
        ),
      );
      assertInvariant(
        wave3Results.every((r) => r.merged && r.cleanedUp),
        seed,
        3,
        `Expected Wave 3 clean retry merges to succeed, got ${JSON.stringify(wave3Results)}`,
      );
      assertInvariant(nodeCheckGate(root).ok, seed, 3, "Wave 3 failed gate.mjs on main");
      assertInvariant(
        fs.readFileSync(path.join(root, `extra_${seed}_1.txt`), "utf8") === "wave2-a\n",
        seed,
        3,
        "Wave 3 missing extra_1 output",
      );
      assertInvariant(
        fs.readFileSync(path.join(root, `extra_${seed}_2.txt`), "utf8") === "wave2-b\n",
        seed,
        3,
        "Wave 3 missing extra_2 output",
      );
      const leakedTmpWave3 = [...listMergeGateTmpDirs()].filter((d) => !gateDirsBeforeWave3.has(d));
      assertInvariant(
        leakedTmpWave3.length === 0,
        seed,
        3,
        `Wave 3 leaked pf-merge-gate dirs: ${leakedTmpWave3.join(", ")}`,
      );
      assertInvariant(
        !parseGitWorktreePaths(root).some((p) => p.includes("pf-merge-gate-")),
        seed,
        3,
        "Wave 3 leaked trial worktree in git worktree list",
      );

      for (const id of createdIds) {
        await manager.cleanup(id, true).catch(() => undefined);
      }
        assertInvariant(
          parseGitWorktreePaths(root).length === 1,
          seed,
          3,
          `Expected only root worktree remaining after cleanup, got ${parseGitWorktreePaths(root).join(", ")}`,
        );
      }
    } finally {
      for (const [key, val] of Object.entries(prevTmpEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  });
});
