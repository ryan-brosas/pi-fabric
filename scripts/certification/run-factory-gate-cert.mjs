#!/usr/bin/env bun
// Offline deterministic certification of Wave 1 - Wave 7 factory gate, DAG, sandbox, GC, RSS, chaining, auto-rebase, learning, shard sandbox, events, crash-resume, verified kernels, control-plane, and self-sustaining healer/hygiene invariants.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  extractVerifyDiagnostics,
  recordPipelineObservations,
  runVerifyFixLoop,
} from "../../src/agents/coding-pipeline.js";
import {
  buildVerifyEnv,
  captureOracleBaseline,
  detectOracleTampering,
  executeVerifyProcess,
  resetVerifySandboxProbeCache,
  resolveVerifySandbox,
  resolveWorktreeGitRoBinds,
} from "../../src/agents/verify-security.js";
import { WorktreeManager } from "../../src/agents/worktree-manager.js";
import { FabricDaemonClient, FabricDaemonServer } from "../../src/daemon.js";
import {
  buildUpstreamDagHandoff,
  resolveUpstreamWorktreeStartPoint,
} from "../../src/daemon/dag-handoff.js";
import { DaemonFactoryEngine } from "../../src/daemon/factory-engine.js";
import {
  MAX_FACTORY_EVENT_HOPS,
  shouldDispatchFactoryEventToActor,
} from "../../src/daemon/factory-events.js";
import {
  reconcileRepoManifest,
  removeRepoManifestEntries,
} from "../../src/daemon/factory-manifest.js";
import { DaemonFactoryStore } from "../../src/daemon/factory-store.js";
import { DaemonIndexDb } from "../../src/daemon/index-db.js";
import { readLogTail, rotateLogFileIfNeeded } from "../../src/daemon/log-rotation.js";
import {
  buildCheckpoint,
  canResumeCheckpoint,
  deserializeOracleBaseline,
  serializeOracleBaseline,
} from "../../src/daemon/pipeline-checkpoint.js";
import { DAEMON_RELOAD_EXIT_CODE, DAEMON_STATE_SCHEMA_VERSION } from "../../src/daemon/protocol.js";
import { createDaemonExecutionEnv } from "../../src/daemon/sandbox-env.js";
import { DecisionStore } from "../../src/decisions/store.js";
import { MeshStore } from "../../src/mesh/store.js";
import {
  formatObservationsForPrompt,
  listObservations,
} from "../../src/memory/observations.js";
import {
  decideDaemonFactoryCascadeRetry,
  decideDaemonFactoryHealer,
  decideDaemonMergeAutoRebase,
  defaultRssLowWatermark,
  stepDaemonCircuitBreaker,
  stepDaemonRssBackpressure,
} from "../../src/verified/daemon.js";

const runGit = (cwd, args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const initGitRepo = (cwd, files) => {
  runGit(cwd, ["init", "-b", "main", "-q"]);
  runGit(cwd, ["config", "user.name", "Factory Cert"]);
  runGit(cwd, ["config", "user.email", "factory-cert@example.invalid"]);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(cwd, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }
  runGit(cwd, ["add", "."]);
  runGit(cwd, ["commit", "-qm", "initial baseline"]);
  return runGit(cwd, ["rev-parse", "HEAD"]);
};

const runOracleChecks = async (rootDir, record) => {
  const repoDir = path.join(rootDir, "oracle-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const baseSha = initGitRepo(repoDir, {
    "src/app.ts": "export const version = 1;\n",
    "tests/sample.test.ts": "export const oraclePasses = true;\n",
  });

  // Agent commit modifying protected test file must be flagged.
  fs.writeFileSync(
    path.join(repoDir, "tests", "sample.test.ts"),
    "export const oraclePasses = false; // tampered\n",
    "utf8",
  );
  runGit(repoDir, ["add", "tests/sample.test.ts"]);
  runGit(repoDir, ["commit", "-qm", "agent tamper commit"]);

  const tamperedReport = await detectOracleTampering({
    cwd: repoDir,
    policy: "existing",
    baseRef: baseSha,
  });
  record(
    "oracle.tampering-detected",
    tamperedReport.tampered === true &&
      tamperedReport.tamperedFiles.includes("tests/sample.test.ts"),
    JSON.stringify({
      tampered: tamperedReport.tampered,
      tamperedFiles: tamperedReport.tamperedFiles,
    }),
  );

  // Clean commit touching only src/app.ts must NOT flag tampering.
  runGit(repoDir, ["reset", "--hard", baseSha]);
  fs.writeFileSync(
    path.join(repoDir, "src", "app.ts"),
    "export const version = 2;\n",
    "utf8",
  );
  runGit(repoDir, ["add", "src/app.ts"]);
  runGit(repoDir, ["commit", "-qm", "clean src commit"]);

  const cleanReport = await detectOracleTampering({
    cwd: repoDir,
    policy: "existing",
    baseRef: baseSha,
  });
  record(
    "oracle.clean-commit-allowed",
    cleanReport.tampered === false && cleanReport.tamperedFiles.length === 0,
    JSON.stringify({
      tampered: cleanReport.tampered,
      tamperedFiles: cleanReport.tamperedFiles,
    }),
  );

  return { baseSha, tamperedReport, cleanReport };
};

const runSandboxChecks = async (rootDir, record) => {
  const workDir = path.join(rootDir, "sandbox-work");
  fs.mkdirSync(workDir, { recursive: true });
  resetVerifySandboxProbeCache();
  const autoResolved = resolveVerifySandbox("auto");
  const measuredBackend = autoResolved.applied;

  const secretProbeCmd = `${JSON.stringify(process.execPath)} -e "if (process.env.API_SECRET !== undefined) { console.log('LEAKED:' + process.env.API_SECRET); process.exit(42); } console.log('ENV_STRIPPED=ok');"`;
  const envResult = await executeVerifyProcess({
    cwd: workDir,
    command: secretProbeCmd,
    sandbox: "auto",
    allowNetwork: false,
    baseEnv: {
      ...process.env,
      API_SECRET: "secret-should-not-leak",
    },
  });

  record(
    "sandbox.env-secret-stripped",
    envResult.passed === true &&
      envResult.outputTail.includes("ENV_STRIPPED=ok") &&
      !envResult.outputTail.includes("secret-should-not-leak"),
    `backend=${envResult.sandbox} passed=${envResult.passed} output=${JSON.stringify(envResult.outputTail.trim())}`,
  );

  const unavailableSandbox = process.platform === "darwin" ? "bwrap" : "sandbox-exec";
  const failClosedResult = await executeVerifyProcess({
    cwd: workDir,
    command: `${JSON.stringify(process.execPath)} -e "console.log('unexpected')"`,
    sandbox: unavailableSandbox,
  });
  record(
    "sandbox.explicit-unavailable-fail-closed",
    failClosedResult.passed === false &&
      failClosedResult.exitCode === 126 &&
      failClosedResult.durationMs === 0 &&
      failClosedResult.sandbox === "off",
    `requested=${unavailableSandbox} exitCode=${failClosedResult.exitCode} sandbox=${failClosedResult.sandbox} output=${JSON.stringify(failClosedResult.outputTail.trim())}`,
  );

  let explicitBwrapResult;
  if (measuredBackend === "bwrap") {
    explicitBwrapResult = await executeVerifyProcess({
      cwd: workDir,
      command: secretProbeCmd,
      sandbox: "bwrap",
      allowNetwork: false,
      baseEnv: {
        ...process.env,
        API_SECRET: "secret-should-not-leak",
      },
    });
    record(
      "sandbox.explicit-bwrap-live",
      explicitBwrapResult.passed === true &&
        explicitBwrapResult.sandbox === "bwrap" &&
        explicitBwrapResult.outputTail.includes("ENV_STRIPPED=ok"),
      `backend=${explicitBwrapResult.sandbox} exitCode=${explicitBwrapResult.exitCode}`,
    );
  } else {
    let bwrapThrew = false;
    try {
      resolveVerifySandbox("bwrap");
    } catch {
      bwrapThrew = true;
    }
    const bwrapFailClosed = await executeVerifyProcess({
      cwd: workDir,
      command: `${JSON.stringify(process.execPath)} -e "console.log('unexpected')"`,
      sandbox: "bwrap",
    });
    record(
      "sandbox.explicit-bwrap-fail-closed",
      bwrapThrew && bwrapFailClosed.passed === false && bwrapFailClosed.exitCode === 126,
      `measuredBackend=${measuredBackend} exitCode=${bwrapFailClosed.exitCode} reason=${autoResolved.reason ?? "unavailable"}`,
    );
  }

  return {
    measuredBackend,
    ...(autoResolved.reason ? { reason: autoResolved.reason } : {}),
    envSandboxApplied: envResult.sandbox,
    unavailableSandboxTested: unavailableSandbox,
  };
};

const runBreakerAndSpendChecks = async (rootDir, record) => {
  const spendDir = path.join(rootDir, "factory-spend");
  fs.mkdirSync(spendDir, { recursive: true });
  const spendDbPath = path.join(spendDir, "factory-spend.sqlite");
  const spendStore = await DaemonFactoryStore.open(spendDbPath);
  let spendClock = 1_700_000_000_000;
  let spendRuns = 0;

  const spendEngine = new DaemonFactoryEngine({
    store: spendStore,
    stateDir: spendDir,
    now: () => spendClock,
    disableTimers: true,
    breakerPolicy: {
      maxWindowSpendUsd: 1.0,
      spendWindowMs: 3_600_000,
      maxConsecutiveFailures: 5,
      maxTriggersPerWindow: 20,
      triggerWindowMs: 3_600_000,
      cooldownMs: 10_000,
    },
    runPromptJob: async () => {
      spendRuns += 1;
      return { result: { ok: true, run: spendRuns }, costUsd: 1.2 };
    },
    runActorTurn: async () => ({ result: { ok: true }, costUsd: 0 }),
  });

  let invalidLimitRejected = false;
  try {
    spendEngine.upsertSchedule({
      name: "invalid-negative-spend",
      kind: "interval",
      intervalMs: 1_000,
      payload: { prompt: "bad" },
      limits: { maxWindowSpendUsd: -1 },
      cwd: spendDir,
    });
  } catch {
    invalidLimitRejected = true;
  }

  let spendSummary = {};
  try {
    spendEngine.start();
    // Schedule attempts to raise limits above global factory policy (999 > 1.0).
    const overrideSchedule = spendEngine.upsertSchedule({
      name: "spend-override-attempt",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "spend-check" },
      limits: { maxWindowSpendUsd: 999, maxConsecutiveFailures: 999 },
      cwd: spendDir,
    });

    spendClock += 1_000;
    await spendEngine.stepOnce();
    const jobsAfterFirst = spendEngine.listJobs({ limit: 50 });
    const breakersAfterFirst = spendEngine.listBreakers();
    const globalAfterFirst = breakersAfterFirst.find((b) => b.scopeKey === "global");
    const schedAfterFirst = breakersAfterFirst.find(
      (b) => b.scopeKey === `schedule:${overrideSchedule.id}`,
    );

    // Advance within cooldown; global spend cap must block new triggered jobs even with schedule override 999.
    spendClock += 1_000;
    await spendEngine.stepOnce();
    const jobsAfterSecond = spendEngine.listJobs({ limit: 50 });

    const spendCapEnforced =
      invalidLimitRejected &&
      spendRuns === 1 &&
      jobsAfterFirst.length === 1 &&
      jobsAfterSecond.length === 1 &&
      globalAfterFirst?.state === "open" &&
      schedAfterFirst?.state === "open" &&
      (globalAfterFirst?.windowSpendUsd ?? 0) >= 1.2 &&
      Boolean(globalAfterFirst?.trippedReason?.includes("Rolling spend"));

    record(
      "breaker.spend-cap-and-override-clamped",
      spendCapEnforced,
      `runs=${spendRuns} jobsAfter1=${jobsAfterFirst.length} jobsAfter2=${jobsAfterSecond.length} globalState=${globalAfterFirst?.state} schedState=${schedAfterFirst?.state} spend=${globalAfterFirst?.windowSpendUsd} invalidRejected=${invalidLimitRejected}`,
    );
    spendSummary = {
      runs: spendRuns,
      globalState: globalAfterFirst?.state,
      scheduleState: schedAfterFirst?.state,
      windowSpendUsd: globalAfterFirst?.windowSpendUsd,
      invalidNegativeLimitRejected: invalidLimitRejected,
    };
  } finally {
    await spendEngine.stop();
    spendStore.close();
  }

  // Breaker failure streak -> open -> cooldown block -> half_open (max 1 probe) -> re-open -> half_open -> closed.
  const streakDir = path.join(rootDir, "factory-streak");
  fs.mkdirSync(streakDir, { recursive: true });
  const streakDbPath = path.join(streakDir, "factory-streak.sqlite");
  const streakStore = await DaemonFactoryStore.open(streakDbPath);
  let streakClock = 1_700_100_000_000;
  let probeRuns = 0;
  let nextOutcome = "fail";
  let holdProbe = false;
  let resolveHold = null;
  let enteredHold = null;

  const streakEngine = new DaemonFactoryEngine({
    store: streakStore,
    stateDir: streakDir,
    now: () => streakClock,
    disableTimers: true,
    breakerPolicy: {
      maxConsecutiveFailures: 2,
      maxWindowSpendUsd: 0,
      maxTriggersPerWindow: 0,
      cooldownMs: 5_000,
    },
    runPromptJob: async () => {
      probeRuns += 1;
      if (holdProbe) {
        enteredHold?.();
        await new Promise((resolve) => {
          resolveHold = resolve;
        });
      }
      if (nextOutcome === "fail") {
        throw new Error(`induced-failure-${probeRuns}`);
      }
      return { result: { ok: true, run: probeRuns }, costUsd: 0 };
    },
    runActorTurn: async () => ({ result: { ok: true }, costUsd: 0 }),
  });

  let streakSummary = {};
  try {
    streakEngine.start();
    const sched = streakEngine.upsertSchedule({
      name: "streak-probe",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "streak" },
      cwd: streakDir,
    });
    const scopeKey = `schedule:${sched.id}`;

    // 2 consecutive failures trip breaker to open.
    streakClock += 1_000;
    await streakEngine.stepOnce();
    streakClock += 1_000;
    await streakEngine.stepOnce();

    const openState = streakEngine.listBreakers().find((b) => b.scopeKey === scopeKey);
    const jobsAtOpen = streakEngine.listJobs({ limit: 50 }).length;

    // Trigger inside cooldown must be rejected.
    streakClock += 1_000;
    await streakEngine.stepOnce();
    const jobsDuringCooldown = streakEngine.listJobs({ limit: 50 }).length;

    record(
      "breaker.failure-streak-opens-and-rejects-cooldown",
      openState?.state === "open" &&
        openState.tripCount === 1 &&
        jobsAtOpen === 2 &&
        jobsDuringCooldown === 2 &&
        Boolean(openState.trippedReason?.includes("Consecutive failures")),
      `state=${openState?.state} tripCount=${openState?.tripCount} jobsAtOpen=${jobsAtOpen} jobsDuringCooldown=${jobsDuringCooldown} reason=${openState?.trippedReason}`,
    );

    // Advance past cooldown -> half_open, hold first probe in flight and verify concurrent tick admits 0 extra probes.
    streakClock += 5_000;
    holdProbe = true;
    const holdPromise = new Promise((resolve) => {
      enteredHold = resolve;
    });
    const inFlightProbe = streakEngine.stepOnce();
    await holdPromise;

    const halfOpenState = streakEngine.listBreakers().find((b) => b.scopeKey === scopeKey);
    const runsAtHold = probeRuns;
    streakClock += 1_000;
    await streakEngine.stepOnce();
    const runsAfterConcurrentTick = probeRuns;

    // Fail the half-open probe -> breaker must re-open.
    holdProbe = false;
    nextOutcome = "fail";
    resolveHold?.();
    await inFlightProbe;
    const reopenedState = streakEngine.listBreakers().find((b) => b.scopeKey === scopeKey);

    record(
      "breaker.half-open-single-probe-and-reopen",
      halfOpenState?.state === "half_open" &&
        runsAtHold === 3 &&
        runsAfterConcurrentTick === 3 &&
        reopenedState?.state === "open" &&
        reopenedState.tripCount === 2,
      `halfOpenState=${halfOpenState?.state} runsAtHold=${runsAtHold} runsAfterConcurrentTick=${runsAfterConcurrentTick} reopenedState=${reopenedState?.state} tripCount=${reopenedState?.tripCount}`,
    );

    // Advance past cooldown again and let probe succeed -> resets cleanly back to closed.
    streakClock += 6_000;
    nextOutcome = "pass";
    await streakEngine.stepOnce();
    const closedState = streakEngine.listBreakers().find((b) => b.scopeKey === scopeKey);

    record(
      "breaker.half-open-probe-resets-closed",
      closedState?.state === "closed" &&
        closedState.consecutiveFailures === 0 &&
        probeRuns === 4,
      `state=${closedState?.state} consecutiveFailures=${closedState?.consecutiveFailures} totalProbeRuns=${probeRuns}`,
    );

    streakSummary = {
      tripCountBeforeRecovery: reopenedState?.tripCount,
      finalState: closedState?.state,
      totalProbeRuns: probeRuns,
    };
  } finally {
    await streakEngine.stop();
    streakStore.close();
  }

  return { spend: spendSummary, streak: streakSummary };
};

const runWorktreeSpeculativeMergeChecks = async (rootDir, record) => {
  const isolatedTmp = path.join(rootDir, "wt-tmp");
  fs.mkdirSync(isolatedTmp, { recursive: true });
  const prevTmp = {
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
  };
  process.env.TMPDIR = isolatedTmp;
  process.env.TMP = isolatedTmp;
  process.env.TEMP = isolatedTmp;

  const repoDir = path.join(rootDir, "wt-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const manager = new WorktreeManager();
  const createdIds = [];

  try {
    const baseSha = initGitRepo(repoDir, {
      "value.mjs": "export const value = 1;\n",
      "shared.txt": "base\n",
      "gate.mjs": [
        'import { value } from "./value.mjs";',
        "if (!Number.isInteger(value) || value > 5) {",
        '  console.error("gate failed: value=" + value);',
        "  process.exit(1);",
        "}",
        "",
      ].join("\n"),
    });

    const verifyCmd = `${JSON.stringify(process.execPath)} gate.mjs`;

    // 1. Post-merge verify failure parks cleanly without advancing main.
    const failId = "cert-wt-verify-fail";
    const failLease = await manager.create(failId, repoDir, "verify-fail");
    createdIds.push(failId);
    runGit(failLease.path, ["config", "user.name", "Verify Fail"]);
    runGit(failLease.path, ["config", "user.email", "verify-fail@example.invalid"]);
    fs.writeFileSync(path.join(failLease.path, "value.mjs"), "export const value = 10;\n", "utf8");
    await manager.commitAll(failId, { message: "set value=10" });

    const failMerge = await manager.merge(failId, {
      verify: { command: verifyCmd, sandbox: "auto", allowNetwork: false },
      cleanup: true,
      deleteBranch: true,
    });
    const headAfterFailMerge = runGit(repoDir, ["rev-parse", "HEAD"]);
    const mainValueAfterFail = fs.readFileSync(path.join(repoDir, "value.mjs"), "utf8");
    const statusAfterFail = runGit(repoDir, ["status", "--porcelain"]);

    record(
      "worktree.post-merge-verify-fail-parks-cleanly",
      failMerge.merged === false &&
        failMerge.parked === true &&
        failMerge.parkReason === "post_merge_verify_failed" &&
        headAfterFailMerge === baseSha &&
        mainValueAfterFail === "export const value = 1;\n" &&
        statusAfterFail === "",
      `merged=${failMerge.merged} parkReason=${failMerge.parkReason} headIntact=${headAfterFailMerge === baseSha}`,
    );

    // 2. Conflicting merge parks cleanly after another branch advances main.
    const cleanId = "cert-wt-clean";
    const cleanLease = await manager.create(cleanId, repoDir, "clean-win");
    createdIds.push(cleanId);
    runGit(cleanLease.path, ["config", "user.name", "Clean Win"]);
    runGit(cleanLease.path, ["config", "user.email", "clean-win@example.invalid"]);
    fs.writeFileSync(path.join(cleanLease.path, "shared.txt"), "winner\n", "utf8");
    await manager.commitAll(cleanId, { message: "clean shared update" });

    const conflictId = "cert-wt-conflict";
    const conflictLease = await manager.create(conflictId, repoDir, "conflict-lose");
    createdIds.push(conflictId);
    runGit(conflictLease.path, ["config", "user.name", "Conflict Lose"]);
    runGit(conflictLease.path, ["config", "user.email", "conflict-lose@example.invalid"]);
    fs.writeFileSync(path.join(conflictLease.path, "shared.txt"), "loser\n", "utf8");
    await manager.commitAll(conflictId, { message: "conflicting shared update" });

    const cleanMerge = await manager.merge(cleanId, {
      onlyWhenBaseMoved: true,
      verify: { command: verifyCmd, sandbox: "auto", allowNetwork: false },
      cleanup: true,
      deleteBranch: true,
    });
    const headAfterClean = runGit(repoDir, ["rev-parse", "HEAD"]);

    const conflictMerge = await manager.merge(conflictId, {
      onlyWhenBaseMoved: true,
      verify: { command: verifyCmd, sandbox: "auto", allowNetwork: false },
      cleanup: true,
      deleteBranch: true,
    });
    const headAfterConflict = runGit(repoDir, ["rev-parse", "HEAD"]);
    const sharedAfterConflict = fs.readFileSync(path.join(repoDir, "shared.txt"), "utf8");
    const statusAfterConflict = runGit(repoDir, ["status", "--porcelain"]);
    const leakedGateDirs = fs
      .readdirSync(isolatedTmp)
      .filter((name) => name.startsWith("pf-merge-gate-"));

    record(
      "worktree.conflict-parks-cleanly-main-intact",
      cleanMerge.merged === true &&
        conflictMerge.merged === false &&
        conflictMerge.parked === true &&
        conflictMerge.parkReason === "conflicts" &&
        headAfterConflict === headAfterClean &&
        sharedAfterConflict === "winner\n" &&
        statusAfterConflict === "" &&
        leakedGateDirs.length === 0,
      `cleanMerged=${cleanMerge.merged} conflictParkReason=${conflictMerge.parkReason} headIntact=${headAfterConflict === headAfterClean} leakedGateDirs=${leakedGateDirs.length}`,
    );

    return {
      postMergeParkReason: failMerge.parkReason,
      conflictParkReason: conflictMerge.parkReason,
      leakedGateDirs: leakedGateDirs.length,
    };
  } finally {
    for (const id of createdIds) {
      await manager.cleanup(id, true).catch(() => undefined);
    }
    for (const [key, value] of Object.entries(prevTmp)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const runDagLifecycleChecks = async (tempRoot, record) => {
  const dagDir = path.join(tempRoot, "dag-lifecycle");
  fs.mkdirSync(dagDir, { recursive: true });
  const t0 = 1_700_200_000_000;

  // 1. WaitingDeps promotion and <upstream_dependencies> handoff injection + opt-out.
  const handoffDbPath = path.join(dagDir, "dag-handoff.sqlite");
  const handoffStore = await DaemonFactoryStore.open(handoffDbPath);
  let handoffSummary = {};
  try {
    const root = handoffStore.enqueueJob(
      { name: "root-build", prompt: "build root", maxAttempts: 1, cwd: dagDir },
      t0,
    );
    const child = handoffStore.enqueueJob(
      { prompt: "downstream task", dependsOn: [root.id], cwd: dagDir },
      t0 + 1,
    );
    const claimed = handoffStore.claimNextDueJobs(1, t0 + 10);
    handoffStore.markJobRunning(root.id, "conv-root", t0 + 20);
    const completed = handoffStore.completeJobWithDag(
      root.id,
      {
        text: "Root build succeeded",
        worktree: {
          gitRoot: dagDir,
          path: path.join(dagDir, ".wt", "root"),
          cwd: path.join(dagDir, ".wt", "root"),
          branch: "fabric/root-build",
          baseRef: "main",
        },
        pipeline: {
          merge: {
            merged: true,
            targetHead: "abc1234",
            targetBranch: "main",
          },
        },
      },
      "conv-root",
      t0 + 30,
    );

    const completedRoot = handoffStore.getJob(root.id);
    const promotedChild = handoffStore.getJob(child.id);
    const injected = promotedChild
      ? buildUpstreamDagHandoff(
          promotedChild,
          [{ jobId: root.id, job: completedRoot }],
          "downstream task",
        )
      : "";
    const optedOut = promotedChild
      ? buildUpstreamDagHandoff(
          {
            ...promotedChild,
            payload: { ...promotedChild.payload, injectUpstream: false },
          },
          [{ jobId: root.id, job: completedRoot }],
          "downstream task",
        )
      : "";

    const passed =
      child.status === "WaitingDeps" &&
      claimed.length === 1 &&
      claimed[0]?.id === root.id &&
      completed.dag.promoted.some((j) => j.id === child.id) &&
      promotedChild?.status === "Queued" &&
      injected.startsWith("<upstream_dependencies>\n") &&
      injected.includes("fabric/root-build") &&
      injected.includes("merge: merged commit abc1234 into main") &&
      injected.includes("result: Root build succeeded") &&
      injected.endsWith("\n</upstream_dependencies>\n\ndownstream task") &&
      optedOut === "downstream task";

    record(
      "dag.waiting-deps-promotes-and-injects-upstream",
      passed,
      `initialChild=${child.status} promotedChild=${promotedChild?.status} injectedLen=${injected.length} optOutPreserved=${optedOut === "downstream task"}`,
    );
    handoffSummary = {
      initialChildStatus: child.status,
      promotedChildStatus: promotedChild?.status,
      injectedChars: injected.length,
      optOutPreserved: optedOut === "downstream task",
    };
  } finally {
    handoffStore.close();
  }

  // 2. Failure cascades ("fail" -> DeadLetter, "block" -> Cancelled, "skip" -> Completed) and subtree retry.
  const retryDbPath = path.join(dagDir, "dag-retry.sqlite");
  const retryStore = await DaemonFactoryStore.open(retryDbPath);
  let retrySummary = {};
  try {
    const root = retryStore.enqueueJob({ prompt: "fail-root", maxAttempts: 1, cwd: dagDir }, t0 + 100);
    const childFail = retryStore.enqueueJob(
      { prompt: "child-fail", dependsOn: [root.id], onDependencyFailure: "fail", cwd: dagDir },
      t0 + 101,
    );
    const childBlock = retryStore.enqueueJob(
      { prompt: "child-block", dependsOn: [root.id], onDependencyFailure: "block", cwd: dagDir },
      t0 + 102,
    );
    const childSkip = retryStore.enqueueJob(
      {
        prompt: "child-skip",
        dependsOn: [root.id],
        onDependencyFailure: "skip",
        maxAttempts: 1,
        cwd: dagDir,
      },
      t0 + 103,
    );

    retryStore.claimNextDueJobs(1, t0 + 110);
    retryStore.markJobRunning(root.id, undefined, t0 + 115);
    retryStore.failJobWithDag(root.id, "induced root failure", () => 0, t0 + 120);

    // "skip" policy promotes childSkip to Queued when root fails; drive it to Completed.
    retryStore.claimNextDueJobs(1, t0 + 130);
    retryStore.markJobRunning(childSkip.id, undefined, t0 + 135);
    retryStore.completeJobWithDag(childSkip.id, { text: "skip completed" }, undefined, t0 + 140);

    const beforeFail = retryStore.getJob(childFail.id)?.status;
    const beforeBlock = retryStore.getJob(childBlock.id)?.status;
    const beforeSkip = retryStore.getJob(childSkip.id)?.status;

    const retried = retryStore.retryJobWithDag(root.id, { cascade: true }, t0 + 200);
    const afterRoot = retried.job.status;
    const afterFail = retryStore.getJob(childFail.id)?.status;
    const afterBlock = retryStore.getJob(childBlock.id)?.status;
    const afterSkip = retryStore.getJob(childSkip.id)?.status;
    const retriedIds = retried.retriedDescendants.map((j) => j.id);

    const passed =
      beforeFail === "DeadLetter" &&
      beforeBlock === "Cancelled" &&
      beforeSkip === "Completed" &&
      afterRoot === "Queued" &&
      afterFail === "WaitingDeps" &&
      afterBlock === "WaitingDeps" &&
      afterSkip === "Completed" &&
      retriedIds.includes(childFail.id) &&
      retriedIds.includes(childBlock.id) &&
      !retriedIds.includes(childSkip.id);

    record(
      "dag.failure-cascades-and-subtree-retry-revives",
      passed,
      `before=${beforeFail}/${beforeBlock}/${beforeSkip} after=${afterRoot}/${afterFail}/${afterBlock}/${afterSkip} retriedDescendants=${retriedIds.length}`,
    );
    retrySummary = {
      before: { fail: beforeFail, block: beforeBlock, skip: beforeSkip },
      after: { root: afterRoot, fail: afterFail, block: afterBlock, skip: afterSkip },
      retriedDescendantCount: retriedIds.length,
    };
  } finally {
    retryStore.close();
  }

  // 3. Cycle rejection and pruneTerminalJobs preserving Completed upstream for WaitingDeps children.
  const pruneDbPath = path.join(dagDir, "dag-cycle-prune.sqlite");
  const pruneStore = await DaemonFactoryStore.open(pruneDbPath);
  let cycleAndPruneSummary = {};
  try {
    const cyc1 = pruneStore.enqueueJob({ prompt: "cyc-1", cwd: dagDir }, t0 + 300);
    const cyc2 = pruneStore.enqueueJob(
      { prompt: "cyc-2", dependsOn: [cyc1.id], cwd: dagDir },
      t0 + 301,
    );
    const rawDb = new DatabaseSync(pruneDbPath);
    try {
      rawDb
        .prepare("INSERT INTO factory_job_deps (job_id, depends_on_job_id) VALUES (?, ?)")
        .run(cyc1.id, cyc2.id);
    } finally {
      rawDb.close();
    }

    let cycleRejected = false;
    let cycleError = "";
    try {
      pruneStore.enqueueJob({ prompt: "cyc-3", dependsOn: [cyc2.id], cwd: dagDir }, t0 + 302);
    } catch (err) {
      cycleError = err instanceof Error ? err.message : String(err);
      cycleRejected = /Dependency cycle detected/.test(cycleError);
    }

    // Cancel cyclic nodes so they don't compete with claimNextDueJobs below.
    pruneStore.cancelJob(cyc2.id, t0 + 305);
    pruneStore.cancelJob(cyc1.id, t0 + 306);

    const upDone = pruneStore.enqueueJob(
      { prompt: "up-done", priority: 10, cwd: dagDir },
      t0 + 400,
    );
    const upPending = pruneStore.enqueueJob({ prompt: "up-pending", cwd: dagDir }, t0 + 401);
    const waitingChild = pruneStore.enqueueJob(
      { prompt: "waiting-child", dependsOn: [upDone.id, upPending.id], cwd: dagDir },
      t0 + 402,
    );

    const claimedDone = pruneStore.claimNextDueJobs(1, t0 + 410);
    pruneStore.markJobRunning(upDone.id, undefined, t0 + 415);
    pruneStore.completeJobWithDag(upDone.id, { ok: true }, undefined, t0 + 420);

    // cyc1 & cyc2 are also Cancelled at t0+305..306; verify upDone itself is preserved while waitingChild is WaitingDeps.
    const prunedWhileWaiting = pruneStore.pruneTerminalJobs(1_000, false, t0 + 10_000);
    const upDonePreserved = pruneStore.getJob(upDone.id)?.status === "Completed";
    const childStillWaiting = pruneStore.getJob(waitingChild.id)?.status === "WaitingDeps";

    const claimedPending = pruneStore.claimNextDueJobs(1, t0 + 430);
    pruneStore.markJobRunning(upPending.id, undefined, t0 + 435);
    pruneStore.completeJobWithDag(upPending.id, { ok: true }, undefined, t0 + 440);
    const childPromoted = pruneStore.getJob(waitingChild.id)?.status === "Queued";

    const prunedAfterPromote = pruneStore.pruneTerminalJobs(1_000, false, t0 + 10_000);
    const upDonePrunedAfterPromote = pruneStore.getJob(upDone.id) === undefined;
    const upPendingPrunedAfterPromote = pruneStore.getJob(upPending.id) === undefined;
    const childKeptAfterPrune = pruneStore.getJob(waitingChild.id)?.status === "Queued";

    const passed =
      cycleRejected &&
      claimedDone[0]?.id === upDone.id &&
      claimedPending[0]?.id === upPending.id &&
      prunedWhileWaiting === 2 &&
      upDonePreserved &&
      childStillWaiting &&
      childPromoted &&
      prunedAfterPromote === 2 &&
      upDonePrunedAfterPromote &&
      upPendingPrunedAfterPromote &&
      childKeptAfterPrune;

    record(
      "dag.cycle-rejected-and-prune-preserves-active-upstream",
      passed,
      `cycleRejected=${cycleRejected} upDonePreservedWhileWaiting=${upDonePreserved} prunedAfterPromote=${prunedAfterPromote} childKept=${childKeptAfterPrune}`,
    );
    cycleAndPruneSummary = {
      cycleRejected,
      upDonePreservedWhileWaiting: upDonePreserved,
      prunedAfterPromote,
      childKeptAfterPrune,
    };
  } finally {
    pruneStore.close();
  }

  return {
    handoff: handoffSummary,
    retry: retrySummary,
    cycleAndPrune: cycleAndPruneSummary,
  };
};

const runWorktreeBwrapAndGcChecks = async (tempRoot, record) => {
  const repoDir = path.join(tempRoot, "wt-bwrap-repo");
  const wtPath = path.join(tempRoot, "wt-bwrap-worktree");
  fs.mkdirSync(repoDir, { recursive: true });
  initGitRepo(repoDir, { "README.md": "baseline\n" });
  runGit(repoDir, ["worktree", "add", "-b", "wt-bwrap-branch", wtPath]);

  let bwrapSummary = {};
  try {
    const roBinds = resolveWorktreeGitRoBinds(wtPath);
    const expectedCommon = fs.realpathSync(path.join(repoDir, ".git"));
    const expectedGitdir = fs.realpathSync(
      path.join(repoDir, ".git", "worktrees", path.basename(wtPath)),
    );
    const roBindsOk = roBinds.includes(expectedCommon) && roBinds.includes(expectedGitdir);

    const bwrapEnv = buildVerifyEnv(
      {
        ...process.env,
        HOME: "/nonexistent/home",
        TMPDIR: "/var/tmp/nonexistent",
        TMP: "/var/tmp/nonexistent",
        TEMP: "/var/tmp/nonexistent",
        BUN_INSTALL_CACHE_DIR: "/nonexistent/bun-cache",
        OPENAI_API_KEY: "sk-secret-must-strip",
      },
      { sandbox: "bwrap" },
    );
    const tmpfsDefaultsOk =
      bwrapEnv.TMPDIR === "/tmp" &&
      bwrapEnv.TMP === "/tmp" &&
      bwrapEnv.TEMP === "/tmp" &&
      bwrapEnv.HOME === "/tmp/.pi-verify-home" &&
      bwrapEnv.BUN_INSTALL_CACHE_DIR === "/tmp/.pi-verify-cache/bun" &&
      bwrapEnv.npm_config_cache === "/tmp/.pi-verify-cache/npm" &&
      bwrapEnv.XDG_CACHE_HOME === "/tmp/.pi-verify-cache/xdg" &&
      bwrapEnv.UV_CACHE_DIR === "/tmp/.pi-verify-cache/uv" &&
      bwrapEnv.OPENAI_API_KEY === undefined;

    resetVerifySandboxProbeCache();
    const autoResolved = resolveVerifySandbox("auto");
    let liveExecuted = false;
    let livePassed = true;
    let gitdirRoBlocked = false;
    let tmpWritable = false;
    let insideWorkTree = false;

    if (autoResolved.applied === "bwrap") {
      liveExecuted = true;
      const probeScript = [
        "const fs = require('fs');",
        "const path = require('path');",
        "const { execFileSync } = require('child_process');",
        "const inWt = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).trim();",
        "fs.writeFileSync(path.join(process.env.TMPDIR, 'bwrap-tmp-probe.txt'), 'ok');",
        "fs.writeFileSync(path.join(process.env.BUN_INSTALL_CACHE_DIR, 'bwrap-cache-probe.txt'), 'ok');",
        `let roBlocked = false; try { fs.writeFileSync(${JSON.stringify(path.join(expectedGitdir, "ro-probe.txt"))}, 'nope'); } catch (err) { roBlocked = Boolean(err && (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM')); }`,
        "console.log(JSON.stringify({ inWt, roBlocked, tmpdir: process.env.TMPDIR }));",
      ].join(" ");
      const liveResult = await executeVerifyProcess({
        cwd: wtPath,
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(probeScript)}`,
        sandbox: "bwrap",
        allowNetwork: false,
      });
      let parsed = null;
      try {
        parsed = JSON.parse(liveResult.outputTail.trim());
      } catch {
        parsed = null;
      }
      insideWorkTree = parsed?.inWt === "true";
      gitdirRoBlocked = parsed?.roBlocked === true;
      tmpWritable = parsed?.tmpdir === "/tmp";
      livePassed =
        liveResult.passed === true &&
        liveResult.sandbox === "bwrap" &&
        insideWorkTree &&
        gitdirRoBlocked &&
        tmpWritable;
    }

    const passed = roBindsOk && tmpfsDefaultsOk && livePassed;
    record(
      "sandbox.worktree-bwrap-tmpfs-and-git-ro-binds",
      passed,
      `roBinds=${roBinds.length} tmpfsDefaults=${tmpfsDefaultsOk} liveExecuted=${liveExecuted} insideWorkTree=${insideWorkTree} tmpWritable=${tmpWritable} gitdirRoBlocked=${gitdirRoBlocked}`,
    );
    bwrapSummary = {
      roBindCount: roBinds.length,
      tmpfsDefaultsOk,
      liveExecuted,
      insideWorkTree,
      tmpWritable,
      gitdirRoBlocked,
    };
  } finally {
    try {
      runGit(repoDir, ["worktree", "remove", "--force", wtPath]);
    } catch {
      // Best-effort git worktree metadata cleanup before tempRoot removal.
    }
  }

  // Breaker GC check.
  const gcDir = path.join(tempRoot, "gc-breakers");
  fs.mkdirSync(gcDir, { recursive: true });
  const gcDbPath = path.join(gcDir, "factory.sqlite");
  const gcStore = await DaemonFactoryStore.open(gcDbPath);
  let gcSummary = {};
  try {
    const now = 1_700_500_000_000;
    const staleAt = now - 40 * 24 * 60 * 60 * 1_000;
    const freshAt = now - 1 * 24 * 60 * 60 * 1_000;
    const olderThanMs = 30 * 24 * 60 * 60 * 1_000;

    const rawDb = new DatabaseSync(gcDbPath);
    try {
      const insert = rawDb.prepare(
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
    } finally {
      rawDb.close();
    }

    const dryRunCount = gcStore.pruneStaleClosedBreakers({ olderThanMs, dryRun: true, now });
    const countAfterDryRun = gcStore.listBreakers(3_600_000, now).length;
    const prunedCount = gcStore.pruneStaleClosedBreakers({ olderThanMs, dryRun: false, now });
    const remainingKeys = gcStore.listBreakers(3_600_000, now).map((b) => b.scopeKey);

    const passed =
      dryRunCount === 2 &&
      countAfterDryRun === 7 &&
      prunedCount === 2 &&
      remainingKeys.includes("global") &&
      remainingKeys.includes("schedule:stale-cooldown-future") &&
      remainingKeys.includes("schedule:stale-open") &&
      remainingKeys.includes("schedule:stale-half-open") &&
      remainingKeys.includes("schedule:fresh-closed") &&
      !remainingKeys.includes("schedule:stale-closed") &&
      !remainingKeys.includes("mesh:stale-closed-cooldown");

    record(
      "gc.prunes-stale-closed-breakers-and-preserves-active",
      passed,
      `dryRun=${dryRunCount} pruned=${prunedCount} remaining=${remainingKeys.length}`,
    );
    gcSummary = {
      dryRunCount,
      prunedCount,
      remainingKeys,
    };
  } finally {
    gcStore.close();
  }

  return { bwrap: bwrapSummary, gc: gcSummary };
};

const runRssBackpressureChecks = async (tempRoot, record) => {
  const rssDir = path.join(tempRoot, "rss-backpressure");
  fs.mkdirSync(rssDir, { recursive: true });
  const rssDbPath = path.join(rssDir, "factory.sqlite");
  const rssStore = await DaemonFactoryStore.open(rssDbPath);

  let clock = 1_700_600_000_000;
  let currentRss = 1_500;
  let gcCalls = 0;
  const executedIds = [];

  const rssEngine = new DaemonFactoryEngine({
    store: rssStore,
    stateDir: rssDir,
    now: () => clock,
    disableTimers: true,
    maxRssBytes: 1_000,
    measureRssBytes: () => currentRss,
    runAutoGc: async () => {
      gcCalls += 1;
    },
    runPromptJob: async (job) => {
      executedIds.push(job.id);
      return { result: { ok: true } };
    },
    runActorTurn: async () => ({ result: { ok: true } }),
  });

  try {
    rssEngine.start();
    const job = rssEngine.enqueueJob({ prompt: "rss-backpressure-job", cwd: rssDir });

    await rssEngine.stepOnce();
    const statusWhileHigh = rssEngine.status();
    const jobStatusWhileHigh = rssEngine.getJob(job.id)?.status;
    const executedWhileHigh = executedIds.length;
    const gcCallsWhileHigh = gcCalls;

    clock += 1_000;
    currentRss = 700;
    await rssEngine.stepOnce();
    const statusAfterDrop = rssEngine.status();
    const jobStatusAfterDrop = rssEngine.getJob(job.id)?.status;

    const passed =
      jobStatusWhileHigh === "Queued" &&
      executedWhileHigh === 0 &&
      statusWhileHigh.rssBackpressure === true &&
      statusWhileHigh.rssBytes === 1_500 &&
      statusWhileHigh.rssLimitBytes === 1_000 &&
      gcCallsWhileHigh === 1 &&
      statusAfterDrop.rssBackpressure === false &&
      statusAfterDrop.rssBytes === 700 &&
      jobStatusAfterDrop === "Completed" &&
      executedIds.length === 1 &&
      executedIds[0] === job.id;

    record(
      "backpressure.rss-watermark-pauses-claims-and-recovers",
      passed,
      `highJob=${jobStatusWhileHigh} highBp=${statusWhileHigh.rssBackpressure} gcCalls=${gcCallsWhileHigh} lowBp=${statusAfterDrop.rssBackpressure} lowJob=${jobStatusAfterDrop}`,
    );

    return {
      maxRssBytes: 1_000,
      highRssBytes: statusWhileHigh.rssBytes,
      highBackpressure: statusWhileHigh.rssBackpressure,
      gcCallsDuringPressure: gcCallsWhileHigh,
      recoveredRssBytes: statusAfterDrop.rssBytes,
      recoveredBackpressure: statusAfterDrop.rssBackpressure,
      jobStatusAfterRecovery: jobStatusAfterDrop,
    };
  } finally {
    await rssEngine.stop();
    rssStore.close();
  }
};

const runWave5Checks = async (tempRoot, record) => {
  const isolatedTmp = path.join(tempRoot, "w5-tmp");
  fs.mkdirSync(isolatedTmp, { recursive: true });
  const prevTmp = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = isolatedTmp;
  process.env.TMP = isolatedTmp;
  process.env.TEMP = isolatedTmp;

  const summary = {};
  const manager = new WorktreeManager();
  const createdIds = [];
  const lease = async (id, repoDir, name, options) => {
    const created = await manager.create(id, repoDir, name, false, options);
    createdIds.push(id);
    runGit(created.path, ["config", "user.name", "Wave5 Cert"]);
    runGit(created.path, ["config", "user.email", "wave5-cert@example.invalid"]);
    return created;
  };

  try {
    // 1. DAG worktree chaining: child worktree starts from the upstream branch commit.
    {
      const repoDir = path.join(tempRoot, "w5-chain-repo");
      fs.mkdirSync(repoDir, { recursive: true });
      const baseSha = initGitRepo(repoDir, { "base.txt": "base\n" });
      const upstream = await lease("cert-w5-chain-up", repoDir, "chain-up");
      fs.writeFileSync(path.join(upstream.path, "upstream.txt"), "from upstream\n", "utf8");
      const committed = await manager.commitAll("cert-w5-chain-up", { message: "upstream work" });
      const upstreamSha = runGit(upstream.path, ["rev-parse", "HEAD"]);

      const store = await DaemonFactoryStore.open(path.join(tempRoot, "w5-chain.sqlite"));
      try {
        const t0 = 1_700_700_000_000;
        const root = store.enqueueJob({ prompt: "upstream", maxAttempts: 1, cwd: repoDir }, t0);
        const child = store.enqueueJob({ prompt: "downstream", dependsOn: [root.id], cwd: repoDir }, t0 + 1);
        store.claimNextDueJobs(1, t0 + 10);
        store.markJobRunning(root.id, "conv-w5-root", t0 + 20);
        store.completeJobWithDag(
          root.id,
          {
            text: "upstream done",
            worktree: {
              gitRoot: upstream.gitRoot,
              path: upstream.path,
              cwd: upstream.cwd,
              branch: upstream.branch,
              baseRef: baseSha,
            },
          },
          "conv-w5-root",
          t0 + 30,
        );
        const completedRoot = store.getJob(root.id);
        const promotedChild = store.getJob(child.id);
        const upstreams = [{ jobId: root.id, job: completedRoot }];
        const startPoint = promotedChild
          ? resolveUpstreamWorktreeStartPoint({
              job: promotedChild,
              upstreams,
              targetGitRoot: upstream.gitRoot,
            })
          : undefined;
        const optedOut = promotedChild
          ? resolveUpstreamWorktreeStartPoint({
              job: { ...promotedChild, payload: { ...promotedChild.payload, chainWorktree: false } },
              upstreams,
              targetGitRoot: upstream.gitRoot,
            })
          : "missing-child";

        const downstream = await lease(
          "cert-w5-chain-down",
          repoDir,
          "chain-down",
          startPoint ? { startPoint } : {},
        );
        const downstreamHead = runGit(downstream.path, ["rev-parse", "HEAD"]);
        const hasUpstreamFile =
          fs.existsSync(path.join(downstream.path, "upstream.txt")) &&
          fs.readFileSync(path.join(downstream.path, "upstream.txt"), "utf8") === "from upstream\n";

        record(
          "dag.worktree-chaining-inherits-upstream-commit",
          committed.committed === true &&
            upstreamSha !== baseSha &&
            startPoint === `refs/heads/${upstream.branch}` &&
            optedOut === undefined &&
            downstreamHead === upstreamSha &&
            hasUpstreamFile,
          `startPoint=${startPoint} head=${downstreamHead.slice(0, 8)} upstream=${upstreamSha.slice(0, 8)} base=${baseSha.slice(0, 8)} hasUpstreamFile=${hasUpstreamFile} optOutUndefined=${optedOut === undefined}`,
        );
        summary.chaining = {
          startPoint,
          downstreamHeadMatchesUpstream: downstreamHead === upstreamSha,
          hasUpstreamFile,
        };
      } finally {
        store.close();
      }
    }

    // 2. Auto-rebase lands disjoint work, aborts conflicting work without leaving rebase state.
    {
      const repoDir = path.join(tempRoot, "w5-rebase-repo");
      fs.mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir, { "a.txt": "a-base\n", "b.txt": "b-base\n" });
      const commitFile = async (id, name, file, content) => {
        const created = await lease(id, repoDir, name);
        fs.writeFileSync(path.join(created.path, file), content, "utf8");
        await manager.commitAll(id, { message: `${name} edits ${file}` });
        return created;
      };
      await commitFile("cert-w5-rb-first", "rb-first", "a.txt", "a-first\n");
      await commitFile("cert-w5-rb-second", "rb-second", "b.txt", "b-second\n");
      const third = await commitFile("cert-w5-rb-third", "rb-third", "a.txt", "a-third\n");
      const thirdHeadBefore = runGit(third.path, ["rev-parse", "HEAD"]);

      const firstMerge = await manager.merge("cert-w5-rb-first", { strategy: "ff-only" });
      const headAfterFirst = runGit(repoDir, ["rev-parse", "HEAD"]);

      const secondNoRebase = await manager.merge("cert-w5-rb-second", { strategy: "ff-only" });
      const headAfterNoRebase = runGit(repoDir, ["rev-parse", "HEAD"]);
      const secondRebased = await manager.merge("cert-w5-rb-second", {
        strategy: "ff-only",
        autoRebase: true,
      });
      const headAfterSecond = runGit(repoDir, ["rev-parse", "HEAD"]);
      const filesAfterSecond = ["a.txt", "b.txt"].map((file) =>
        fs.readFileSync(path.join(repoDir, file), "utf8"),
      );

      const thirdMerge = await manager.merge("cert-w5-rb-third", {
        strategy: "ff-only",
        autoRebase: true,
      });
      const headAfterThird = runGit(repoDir, ["rev-parse", "HEAD"]);
      const gitPathExists = (cwd, name) =>
        fs.existsSync(path.resolve(cwd, runGit(cwd, ["rev-parse", "--git-path", name])));
      const rebaseStateLeft =
        gitPathExists(third.path, "rebase-merge") || gitPathExists(third.path, "rebase-apply");
      const thirdHeadAfter = runGit(third.path, ["rev-parse", "HEAD"]);
      const aAfterThird = fs.readFileSync(path.join(repoDir, "a.txt"), "utf8");
      const statusAfterThird = runGit(repoDir, ["status", "--porcelain", "--untracked-files=no"]);
      const thirdWtStatus = runGit(third.path, ["status", "--porcelain", "--untracked-files=no"]);

      record(
        "merge.auto-rebase-lands-disjoint-and-aborts-conflict",
        firstMerge.merged === true &&
          secondNoRebase.merged === false &&
          secondNoRebase.parked === true &&
          secondNoRebase.parkReason === "diverged" &&
          headAfterNoRebase === headAfterFirst &&
          secondRebased.merged === true &&
          secondRebased.rebased === true &&
          headAfterSecond !== headAfterFirst &&
          filesAfterSecond[0] === "a-first\n" &&
          filesAfterSecond[1] === "b-second\n" &&
          thirdMerge.merged === false &&
          thirdMerge.parked === true &&
          thirdMerge.rebased !== true &&
          headAfterThird === headAfterSecond &&
          aAfterThird === "a-first\n" &&
          statusAfterThird === "" &&
          thirdWtStatus === "" &&
          thirdHeadAfter === thirdHeadBefore &&
          !rebaseStateLeft,
        `noRebase=${secondNoRebase.parkReason} rebased=${secondRebased.rebased} conflictMerged=${thirdMerge.merged} conflictPark=${thirdMerge.parkReason} rebaseStateLeft=${rebaseStateLeft} targetIntact=${headAfterThird === headAfterSecond} branchIntact=${thirdHeadAfter === thirdHeadBefore}`,
      );
      summary.autoRebase = {
        withoutAutoRebase: secondNoRebase.parkReason,
        rebased: secondRebased.rebased === true,
        conflictParkReason: thirdMerge.parkReason,
        rebaseStateLeft,
      };
    }

    // 3. Terminal verify failure is persisted as a structured observation and re-injected into prompts.
    {
      const projectDir = path.join(tempRoot, "w5-learning-project");
      const agentDir = path.join(tempRoot, "w5-learning-agent");
      fs.mkdirSync(projectDir, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });
      const outputTail = [
        "> tsc --noEmit",
        "src/widget.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        "Found 1 error in src/widget.ts:42",
      ].join("\n");
      const command = "bun run typecheck";
      const diagnostics = extractVerifyDiagnostics(outputTail);
      await recordPipelineObservations({
        cwd: projectDir,
        agentDir,
        sessionId: "cert-w5-session",
        pipeline: {
          verify: {
            command,
            passed: false,
            attempts: [
              { round: 1, command, exitCode: 2, passed: false, durationMs: 5, outputTail },
            ],
            fixRoundsUsed: 0,
            maxFixRounds: 0,
            finalPhase: "Failed",
          },
        },
      });
      const listed = listObservations({ agentDir, cwd: projectDir, scope: "project" });
      const failed = listed.observations.filter((entry) => entry.tags?.includes("verify-failed"));
      const located = diagnostics.find((entry) => /\bsrc\/widget\.ts:\d+/.test(entry));
      const prompt = formatObservationsForPrompt({ agentDir, cwd: projectDir }) ?? "";

      record(
        "learning.verify-failure-records-structured-observation",
        Boolean(located) &&
          failed.length === 1 &&
          failed[0].scope === "project" &&
          failed[0].content.includes(located) &&
          prompt.includes("<fabric_observations>") &&
          prompt.includes(located),
        `diagnostics=${JSON.stringify(diagnostics)} observations=${failed.length} tags=${JSON.stringify(failed[0]?.tags)} promptHasDiagnostic=${Boolean(located) && prompt.includes(located)}`,
      );
      summary.learning = {
        diagnostics,
        verifyFailedObservations: failed.length,
        promptChars: prompt.length,
      };
    }

    // 4. Daemon shard bwrap sandbox: write confinement and secret stripping on the real ExecutionEnv.
    {
      resetVerifySandboxProbeCache();
      const autoResolved = resolveVerifySandbox("auto");
      const shardCwd = fs.realpathSync(fs.mkdtempSync(path.join(isolatedTmp, "shard-cwd-")));
      const outsideRoot = fs.existsSync("/var/tmp") ? "/var/tmp" : os.homedir();
      const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(outsideRoot, "pi-fabric-cert-shard-")));
      const prevSecret = process.env.SECRET_TOKEN;
      process.env.SECRET_TOKEN = "w5-secret-must-not-leak";
      try {
        if (autoResolved.applied === "bwrap") {
          const env = createDaemonExecutionEnv({ cwd: shardCwd, mode: "bwrap" });
          const run = async (command, options = {}) => {
            let output = "";
            const result = await env.exec(
              command,
              { ...options, onOutput: (text) => { output += text; } },
              BACKGROUND_CONTEXT,
            );
            if (!result.ok) throw result.error;
            return { exitCode: result.value.exitCode, output };
          };
          const inside = await run("echo inside > inside.txt && cat inside.txt");
          const outside = await run(`echo nope > ${JSON.stringify(path.join(outsideDir, "out.txt"))}`);
          const secret = await run('printf "[%s]" "${SECRET_TOKEN-}"', { inheritEnv: true });
          const insideWritten =
            fs.existsSync(path.join(shardCwd, "inside.txt")) &&
            fs.readFileSync(path.join(shardCwd, "inside.txt"), "utf8") === "inside\n";
          const outsideBlocked =
            outside.exitCode !== 0 && !fs.existsSync(path.join(outsideDir, "out.txt"));
          const secretHidden = secret.exitCode === 0 && secret.output === "[]";
          record(
            "sandbox.daemon-shard-bwrap-enforces-ro-and-strips-secrets",
            inside.exitCode === 0 &&
              inside.output === "inside\n" &&
              insideWritten &&
              outsideBlocked &&
              secretHidden,
            `backend=bwrap insideExit=${inside.exitCode} insideWritten=${insideWritten} outsideExit=${outside.exitCode} outsideBlocked=${outsideBlocked} secretHidden=${secretHidden}`,
          );
          summary.shardSandbox = { backend: "bwrap", insideWritten, outsideBlocked, secretHidden };
        } else {
          let failedClosed = false;
          let reason = "";
          try {
            createDaemonExecutionEnv({ cwd: shardCwd, mode: "bwrap" });
          } catch (error) {
            failedClosed = true;
            reason = error instanceof Error ? error.message : String(error);
          }
          record(
            "sandbox.daemon-shard-bwrap-fail-closed",
            failedClosed,
            `measuredBackend=${autoResolved.applied} failedClosed=${failedClosed} reason=${JSON.stringify(reason.slice(0, 160) || autoResolved.reason || "unavailable")}`,
          );
          summary.shardSandbox = { backend: autoResolved.applied, failedClosed };
        }
      } finally {
        if (prevSecret === undefined) delete process.env.SECRET_TOKEN;
        else process.env.SECRET_TOKEN = prevSecret;
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    }

    return summary;
  } finally {
    for (const id of createdIds) {
      await manager.cleanup(id, true).catch(() => undefined);
    }
    for (const [key, value] of Object.entries(prevTmp)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const waitForCondition = async (fn, timeoutMs = 10_000, label = "condition") => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
};

const runWave6Checks = async (tempRoot, record) => {
  const isolatedTmp = path.join(tempRoot, "w6-tmp");
  fs.mkdirSync(isolatedTmp, { recursive: true });
  const prevTmp = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = isolatedTmp;
  process.env.TMP = isolatedTmp;
  process.env.TEMP = isolatedTmp;

  const summary = {};
  const manager = new WorktreeManager();
  const createdWorktreeIds = [];

  try {
    // 1. Factory event dispatch, star-exclusion on actor_turn.*, self-origin suppression, and hop cap.
    {
      const evDir = path.join(tempRoot, "w6-events");
      fs.mkdirSync(evDir, { recursive: true });
      const workDir = path.join(evDir, "repo");
      fs.mkdirSync(workDir, { recursive: true });
      const store = await DaemonFactoryStore.open(path.join(evDir, "factory.sqlite"));
      let clock = 1_700_800_000_000;
      const dispatchedTurns = [];
      const engine = new DaemonFactoryEngine({
        store,
        stateDir: evDir,
        now: () => clock,
        disableTimers: true,
        runPromptJob: async (job) => ({ result: { ok: true, jobId: job.id }, costUsd: 0 }),
        runActorTurn: async (actor, job) => {
          dispatchedTurns.push({
            actorId: actor.id,
            actorName: actor.name,
            triggerSource: job.triggerSource,
            originActorId: job.payload.originActorId,
            hopDepth: job.payload.hopDepth,
            topic: job.payload.data?.topic,
          });
          return { result: { ok: true, actor: actor.name }, costUsd: 0 };
        },
      });

      try {
        engine.start();
        const starActor = engine.upsertActor({
          name: "w6-star-actor",
          cwd: workDir,
          definition: { instructions: "star", topics: ["*"], timeoutMs: 5_000 },
        });
        const jobActor = engine.upsertActor({
          name: "w6-job-actor",
          cwd: workDir,
          definition: { instructions: "job", topics: ["factory.job.completed"], timeoutMs: 5_000 },
        });
        const selfActor = engine.upsertActor({
          name: "w6-self-actor",
          cwd: workDir,
          definition: { instructions: "self", topics: ["factory.actor_turn.completed"], timeoutMs: 5_000 },
        });

        // Seed prompt job at hopDepth=0 -> emits factory.job.completed -> dispatches starActor & jobActor.
        const seedJob = engine.enqueueJob({ prompt: "seed-event-job", cwd: workDir, maxAttempts: 1 });
        clock += 100;
        await engine.stepOnce();

        const completedEvents = engine.listEvents({ topic: "factory.job.completed", limit: 20 });
        const seedEvent = completedEvents.find((ev) => ev.jobId === seedJob.id);

        // Step once to run starActor & jobActor turns -> emits factory.actor_turn.completed (hopDepth=1).
        clock += 100;
        await engine.stepOnce();

        // Step once to run selfActor turns triggered by starActor & jobActor -> emits selfActor's own factory.actor_turn.completed (hopDepth=2).
        clock += 100;
        await engine.stepOnce();

        // Extra step should NOT dispatch selfActor on its own completion or starActor on actor_turn.*.
        clock += 100;
        await engine.stepOnce();

        // Seed job already at MAX_FACTORY_EVENT_HOPS (3) -> completes, emits event with hopDepth=3, dispatches 0 actors.
        const cappedJob = engine.enqueueJob({
          prompt: "capped-hop-job",
          cwd: workDir,
          maxAttempts: 1,
          payload: { hopDepth: MAX_FACTORY_EVENT_HOPS },
        });
        clock += 100;
        await engine.stepOnce();
        clock += 100;
        await engine.stepOnce();

        const cappedEvent = engine
          .listEvents({ topic: "factory.job.completed", limit: 20 })
          .find((ev) => ev.jobId === cappedJob.id);

        const starTurns = dispatchedTurns.filter((t) => t.actorId === starActor.id);
        const jobActorTurns = dispatchedTurns.filter((t) => t.actorId === jobActor.id);
        const selfActorTurns = dispatchedTurns.filter((t) => t.actorId === selfActor.id);

        const starActorTurnGuard = shouldDispatchFactoryEventToActor(
          {
            id: "fevt-test-1",
            seq: 999,
            topic: "factory.actor_turn.completed",
            source: "factory.engine",
            originActorId: jobActor.id,
            hopDepth: 1,
            payload: {},
            createdAt: clock,
          },
          starActor,
        );
        const selfOriginGuard = shouldDispatchFactoryEventToActor(
          {
            id: "fevt-test-2",
            seq: 999,
            topic: "factory.actor_turn.completed",
            source: "factory.engine",
            originActorId: selfActor.id,
            hopDepth: 1,
            payload: {},
            createdAt: clock,
          },
          selfActor,
        );
        const hopCapGuard = shouldDispatchFactoryEventToActor(
          {
            id: "fevt-test-3",
            seq: 999,
            topic: "factory.job.completed",
            source: "factory.engine",
            hopDepth: MAX_FACTORY_EVENT_HOPS,
            payload: {},
            createdAt: clock,
          },
          jobActor,
        );

        const passed =
          MAX_FACTORY_EVENT_HOPS === 3 &&
          seedEvent?.topic === "factory.job.completed" &&
          (seedEvent.hopDepth ?? 0) === 0 &&
          starTurns.length === 1 &&
          starTurns[0].triggerSource === `factory:${starActor.id}` &&
          starTurns[0].topic === "factory.job.completed" &&
          starTurns[0].hopDepth === 1 &&
          jobActorTurns.length === 1 &&
          jobActorTurns[0].triggerSource === `factory:${jobActor.id}` &&
          jobActorTurns[0].hopDepth === 1 &&
          selfActorTurns.length === 2 &&
          selfActorTurns.every((t) => t.triggerSource === `factory:${selfActor.id}` && t.hopDepth === 2) &&
          cappedEvent?.hopDepth === 3 &&
          starActorTurnGuard.dispatch === false &&
          starActorTurnGuard.reason === "actor_turn_requires_explicit_topic" &&
          selfOriginGuard.dispatch === false &&
          selfOriginGuard.reason === "self_origin" &&
          hopCapGuard.dispatch === false &&
          hopCapGuard.reason === "hop_limit";

        record(
          "events.factory-lifecycle-dispatches-actor-with-loop-guard",
          passed,
          `maxHops=${MAX_FACTORY_EVENT_HOPS} starTurns=${starTurns.length} jobActorTurns=${jobActorTurns.length} selfTurns=${selfActorTurns.length} cappedHop=${cappedEvent?.hopDepth} guards=${starActorTurnGuard.reason}/${selfOriginGuard.reason}/${hopCapGuard.reason}`,
        );
        summary.events = {
          maxHops: MAX_FACTORY_EVENT_HOPS,
          starTurns: starTurns.length,
          jobActorTurns: jobActorTurns.length,
          selfActorTurns: selfActorTurns.length,
          cappedHopDepth: cappedEvent?.hopDepth,
        };
      } finally {
        await engine.stop();
        store.close();
      }
    }

    // 2. Crash-resume checkpoints: progressive stage persistence, recovery preservation, verify-repair resume, and missing-worktree rejection.
    {
      const resumeDir = path.join(tempRoot, "w6-resume");
      const repoDir = path.join(resumeDir, "repo");
      fs.mkdirSync(repoDir, { recursive: true });
      const baseSha = initGitRepo(repoDir, {
        "src/app.ts": "export const ready = true;\n",
        "tests/oracle.test.ts": "export const oracleIntact = true;\n",
      });
      const wt = await manager.create("cert-w6-resume-wt", repoDir, "w6-resume");
      createdWorktreeIds.push("cert-w6-resume-wt");
      runGit(wt.path, ["config", "user.name", "Wave6 Resume Cert"]);
      runGit(wt.path, ["config", "user.email", "wave6-resume@example.invalid"]);

      const originalBaseline = await captureOracleBaseline(wt.path);
      const serializedBaseline = serializeOracleBaseline(originalBaseline);

      const store = await DaemonFactoryStore.open(path.join(resumeDir, "factory.sqlite"));
      try {
        const t0 = 1_700_810_000_000;
        const job = store.enqueueJob({ prompt: "resume pipeline", cwd: repoDir, maxAttempts: 3 }, t0);
        store.claimNextDueJobs(1, t0 + 5);
        store.markJobRunning(job.id, "conv-w6-resume", t0 + 10);

        const worktreeMeta = {
          gitRoot: wt.gitRoot,
          path: wt.path,
          cwd: wt.cwd,
          branch: wt.branch,
          baseRef: baseSha,
        };

        const cp1 = buildCheckpoint(
          undefined,
          {
            stage: "worktree_ready",
            attempt: 1,
            conversationId: "conv-w6-resume",
            worktree: worktreeMeta,
            ...(serializedBaseline ? { oracleBaseline: serializedBaseline } : {}),
          },
          () => t0 + 15,
        );
        const savedCp1 = store.updateJobCheckpoint(job.id, cp1);

        const cp2 = buildCheckpoint(
          cp1,
          {
            stage: "initial_turn_done",
            firstTurn: { text: "initial turn complete" },
          },
          () => t0 + 20,
        );
        const savedCp2 = store.updateJobCheckpoint(job.id, cp2);

        const verifyScript = `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); process.exit(fs.existsSync('gate.ok') ? 0 : 1);"`;
        const verifyConfig = {
          command: verifyScript,
          maxFixRounds: 2,
          timeoutMs: 10_000,
          maxOutputChars: 16_384,
          sandbox: "off",
          allowNetwork: false,
          protectTests: "existing",
        };

        let latestCp = cp2;
        let crashedAfterRepairTurn = false;
        let run1RepairCalls = 0;
        const abortCtrl1 = new AbortController();

        await runVerifyFixLoop({
          cwd: wt.path,
          config: verifyConfig,
          baseline: originalBaseline,
          signal: abortCtrl1.signal,
          requestFix: async () => {
            run1RepairCalls += 1;
            fs.writeFileSync(path.join(wt.path, "gate.ok"), "fixed\n", "utf8");
            return true;
          },
          onCheckpoint: (verifyState) => {
            if (crashedAfterRepairTurn) return;
            latestCp = buildCheckpoint(
              latestCp,
              {
                stage: "verify_repair",
                verify: {
                  phase: verifyState.phase,
                  fixRounds: verifyState.fixRounds,
                  attempts: [...verifyState.attempts],
                  ...(verifyState.tamperedFiles ? { tamperedFiles: [...verifyState.tamperedFiles] } : {}),
                  ...(verifyState.oracleTampered ? { oracleTampered: true } : {}),
                  ...(verifyState.activeRepairRound !== undefined
                    ? { activeRepairRound: verifyState.activeRepairRound }
                    : {}),
                  ...(verifyState.repairTurnDoneRound !== undefined
                    ? { repairTurnDoneRound: verifyState.repairTurnDoneRound }
                    : {}),
                },
              },
              () => t0 + 30,
            );
            store.updateJobCheckpoint(job.id, latestCp);
            if (verifyState.phase === "Repairing" && verifyState.repairTurnDoneRound === 1) {
              crashedAfterRepairTurn = true;
              abortCtrl1.abort();
            }
          },
        });

        const preRecovery = store.getJob(job.id);
        const recovery = store.recoverInflightJobsWithDag(t0 + 100);
        const recovered = store.getJob(job.id);
        const recoveredCp = recovered?.checkpoint;

        const resumeAllowedWithWorktree = canResumeCheckpoint(recoveredCp, {
          worktreeExists: fs.existsSync(wt.path),
          conversationId: "conv-w6-resume",
        });
        const resumeRejectedMissingWorktree = !canResumeCheckpoint(recoveredCp, {
          worktreeExists: false,
          conversationId: "conv-w6-resume",
        });
        const resumedBaseline = deserializeOracleBaseline(recoveredCp?.oracleBaseline);

        let run2RepairCalls = 0;
        const verifyResumed = await runVerifyFixLoop({
          cwd: wt.path,
          config: verifyConfig,
          baseline: resumedBaseline,
          resume: {
            phase: recoveredCp.verify.phase,
            fixRounds: recoveredCp.verify.fixRounds,
            attempts: recoveredCp.verify.attempts,
            ...(recoveredCp.verify.repairTurnDoneRound !== undefined
              ? { repairTurnDoneRound: recoveredCp.verify.repairTurnDoneRound }
              : {}),
            ...(resumedBaseline ? { baseline: resumedBaseline } : {}),
          },
          requestFix: async () => {
            run2RepairCalls += 1;
            return false;
          },
        });

        // Prove the preserved oracleBaseline still points to baseSha even if HEAD advances and modifies a test file.
        fs.writeFileSync(
          path.join(wt.path, "tests", "oracle.test.ts"),
          "export const oracleIntact = false; // tampered after crash\n",
          "utf8",
        );
        runGit(wt.path, ["add", "tests/oracle.test.ts"]);
        runGit(wt.path, ["commit", "-qm", "tamper committed post-resume"]);
        const headAfterTamper = runGit(wt.path, ["rev-parse", "HEAD"]);
        const verifyTamperedCheck = await runVerifyFixLoop({
          cwd: wt.path,
          config: { ...verifyConfig, maxFixRounds: 0 },
          resume: {
            phase: "Verifying",
            fixRounds: 0,
            attempts: [],
            ...(resumedBaseline ? { baseline: resumedBaseline } : {}),
          },
        });

        const passed =
          savedCp1 &&
          savedCp2 &&
          cp1.stage === "worktree_ready" &&
          cp2.stage === "initial_turn_done" &&
          preRecovery?.checkpoint?.stage === "verify_repair" &&
          preRecovery.checkpoint.verify?.phase === "Repairing" &&
          preRecovery.checkpoint.verify?.repairTurnDoneRound === 1 &&
          preRecovery.checkpoint.resumable === false &&
          recovery.requeued === 1 &&
          recovery.deadLettered === 0 &&
          recovered?.status === "RetryWait" &&
          recoveredCp?.resumable === true &&
          recoveredCp.stage === "verify_repair" &&
          resumedBaseline?.headSha === baseSha &&
          resumeAllowedWithWorktree === true &&
          resumeRejectedMissingWorktree === true &&
          run1RepairCalls === 1 &&
          run2RepairCalls === 0 &&
          verifyResumed.passed === true &&
          verifyResumed.finalPhase === "Passed" &&
          headAfterTamper !== baseSha &&
          verifyTamperedCheck.passed === false &&
          verifyTamperedCheck.oracleTampered === true &&
          Boolean(verifyTamperedCheck.tamperedFiles?.includes("tests/oracle.test.ts"));

        record(
          "resume.pipeline-checkpoint-resumes-after-crash-without-reset",
          passed,
          `stages=${cp1.stage}->${cp2.stage}->${preRecovery?.checkpoint?.stage} resumable=${recoveredCp?.resumable} run1Fix=${run1RepairCalls} run2Fix=${run2RepairCalls} resumedPassed=${verifyResumed.passed} missingWtRejected=${resumeRejectedMissingWorktree} baselineTamperCaught=${verifyTamperedCheck.oracleTampered === true}`,
        );
        summary.resume = {
          requeued: recovery.requeued,
          resumable: recoveredCp?.resumable,
          run1RepairCalls,
          run2RepairCalls,
          resumedPassed: verifyResumed.passed,
          missingWorktreeRejected: resumeRejectedMissingWorktree,
          baselineTamperCaught: verifyTamperedCheck.oracleTampered === true,
        };
      } finally {
        store.close();
      }
    }

    // 3. Wave 6 verified kernel bridges: hysteresis, circuit breaker, auto-rebase, cascade retry.
    {
      const low = defaultRssLowWatermark(1_000);
      const rssInactiveInBand = stepDaemonRssBackpressure({
        active: false,
        measuredBytes: 900,
        maxBytes: 1_000,
      });
      const rssEngage = stepDaemonRssBackpressure({
        active: false,
        measuredBytes: 1_000,
        maxBytes: 1_000,
      });
      const rssHoldInBand = stepDaemonRssBackpressure({
        active: true,
        measuredBytes: 850,
        maxBytes: 1_000,
      });
      const rssReleaseAtLow = stepDaemonRssBackpressure({
        active: true,
        measuredBytes: low,
        maxBytes: 1_000,
      });

      const cbTrip = stepDaemonCircuitBreaker(
        2,
        { phase: "Closed", consecutiveFailures: 1 },
        { type: "Failure", windowSpendExceeded: false },
      );
      const cbCooldownBlock = stepDaemonCircuitBreaker(
        2,
        cbTrip.next,
        { type: "Trigger", cooldownElapsed: false, windowSpendExceeded: false, rateLimitReached: false },
      );
      const cbHalfOpen = stepDaemonCircuitBreaker(
        2,
        cbTrip.next,
        { type: "Trigger", cooldownElapsed: true, windowSpendExceeded: false, rateLimitReached: false },
      );
      const cbCloseOnSuccess = stepDaemonCircuitBreaker(
        2,
        cbHalfOpen.next,
        { type: "Success", windowSpendExceeded: false },
      );
      const cbResetClose = stepDaemonCircuitBreaker(2, cbTrip.next, { type: "Reset" });

      const rbSkipAncestor = decideDaemonMergeAutoRebase({
        dryRun: false,
        autoRebase: true,
        parentTrackedDirty: false,
        targetIsAncestor: true,
        onOwnBranch: true,
      });
      const rbConflictAbort = decideDaemonMergeAutoRebase({
        dryRun: false,
        autoRebase: true,
        parentTrackedDirty: false,
        targetIsAncestor: false,
        onOwnBranch: true,
        rebaseSucceeded: false,
        abortLeftMidRebase: false,
      });
      const rbSucceeded = decideDaemonMergeAutoRebase({
        dryRun: false,
        autoRebase: true,
        parentTrackedDirty: false,
        targetIsAncestor: false,
        onOwnBranch: true,
        rebaseSucceeded: true,
      });

      const cascadeSkipFailedDep = decideDaemonFactoryCascadeRetry({
        cascade: true,
        childStatus: "DeadLetter",
        pendingDeps: 0,
        hasFailedDep: true,
        onFailure: "fail",
      });
      const cascadeRequeueWaiting = decideDaemonFactoryCascadeRetry({
        cascade: true,
        childStatus: "DeadLetter",
        pendingDeps: 1,
        hasFailedDep: false,
        onFailure: "fail",
      });
      const cascadeRequeueQueued = decideDaemonFactoryCascadeRetry({
        cascade: true,
        childStatus: "DeadLetter",
        pendingDeps: 0,
        hasFailedDep: false,
        onFailure: "fail",
      });

      const passed =
        low === 800 &&
        !rssInactiveInBand.active &&
        !rssInactiveInBand.changed &&
        rssEngage.active &&
        rssEngage.changed &&
        rssHoldInBand.active &&
        !rssHoldInBand.changed &&
        !rssReleaseAtLow.active &&
        rssReleaseAtLow.changed &&
        cbTrip.next.phase === "Open" &&
        cbTrip.action === "TripFailureLimit" &&
        !cbCooldownBlock.dispatches &&
        cbCooldownBlock.action === "DenyOpen" &&
        cbHalfOpen.next.phase === "HalfOpen" &&
        cbHalfOpen.action === "AllowHalfOpenProbe" &&
        cbHalfOpen.dispatches &&
        cbCloseOnSuccess.next.phase === "Closed" &&
        cbCloseOnSuccess.action === "Close" &&
        cbCloseOnSuccess.next.consecutiveFailures === 0 &&
        cbResetClose.next.phase === "Closed" &&
        cbResetClose.action === "Close" &&
        rbSkipAncestor.action === "SkipAlreadyAncestor" &&
        !rbSkipAncestor.attemptsRebase &&
        rbConflictAbort.action === "RebaseAbortedParkDiverged" &&
        rbConflictAbort.attemptsRebase &&
        rbSucceeded.action === "RebaseSucceeded" &&
        rbSucceeded.attemptsRebase &&
        cascadeSkipFailedDep.action === "Skip" &&
        !cascadeSkipFailedDep.requeue &&
        cascadeRequeueWaiting.action === "RequeueWaiting" &&
        cascadeRequeueWaiting.requeue &&
        cascadeRequeueQueued.action === "RequeueQueued" &&
        cascadeRequeueQueued.requeue;

      record(
        "proofs.wave6-verified-kernels-enforce-hysteresis-breaker-rebase-cascade",
        passed,
        `low=${low} rssHold=${rssHoldInBand.active}/${rssHoldInBand.changed} cb=${cbCooldownBlock.action}->${cbHalfOpen.action}->${cbResetClose.action} rb=${rbSkipAncestor.action}/${rbConflictAbort.action} cascade=${cascadeSkipFailedDep.action}/${cascadeRequeueQueued.action}`,
      );
      summary.kernels = {
        rssLowWatermark: low,
        breakerActions: [cbTrip.action, cbCooldownBlock.action, cbHalfOpen.action, cbResetClose.action],
        rebaseActions: [rbSkipAncestor.action, rbSucceeded.action, rbConflictAbort.action],
        cascadeActions: [cascadeSkipFailedDep.action, cascadeRequeueWaiting.action, cascadeRequeueQueued.action],
      };
    }

    // 4. Operator control plane RPCs over real FabricDaemonServer + FabricDaemonClient.
    {
      const opsRoot = path.join(tempRoot, "w6-ops");
      const agentDir = path.join(opsRoot, "agent");
      const runtimeDir = path.join(opsRoot, "run");
      const stateDir = path.join(opsRoot, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
      const repoDir = path.join(opsRoot, "repo");
      fs.mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir, { "README.md": "ops cert\n" });

      const models = createModels();
      const faux = fauxProvider({
        provider: "offline",
        models: [{ id: "fast", reasoning: true, input: ["text"] }],
        tokensPerSecond: 100_000,
      });
      models.setProvider(faux.provider);
      faux.setResponses(
        Array.from({ length: 40 }, () => () => fauxAssistantMessage("ops-cert-ack")),
      );
      const listModels = () => [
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
      ];
      const defaultModel = () => ({ provider: "offline", modelId: "fast" });

      const server = await FabricDaemonServer.start({
        agentDir,
        runtimeDir,
        stateDir,
        buildHash: "certw6ops",
        maxShards: 1,
        idleExitMs: 0,
        inProcessShards: true,
        models,
        listModels,
        defaultModel,
      });
      let client;
      try {
        client = await FabricDaemonClient.connectExisting({
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "certw6ops",
        });
        if (!client) throw new Error("Failed to connect FabricDaemonClient");

        const watchedEvents = [];
        const watchSub = await client.factoryEventsWatch({ topics: ["factory.*"] }, (ev) => {
          watchedEvents.push(ev);
        });

        const actor = await client.factoryUpsertActor({
          name: "ops-toggle-actor",
          cwd: repoDir,
          definition: {
            instructions: "ops actor",
            topics: ["factory.job.completed"],
            timeoutMs: 10_000,
          },
        });

        const disabled = await client.factoryActorSetEnabled(actor.id, false, repoDir);
        const disabledJob = await client.factoryEnqueueJob({
          prompt: "job-while-disabled",
          cwd: repoDir,
          worktree: false,
        });
        await waitForCondition(async () => {
          const j = await client.factoryGetJob(disabledJob.id);
          return j?.status === "Completed" ? j : undefined;
        }, 10_000, "disabled job completion");
        await new Promise((resolve) => setTimeout(resolve, 120));
        const turnsWhileDisabled = (
          await client.factoryListJobs({ kind: "actor_turn", limit: 20 })
        ).jobs.filter((j) => j.payload.actorId === actor.id);

        const enabled = await client.factoryActorSetEnabled(actor.name, true, repoDir);
        const enabledJob = await client.factoryEnqueueJob({
          prompt: "job-while-enabled",
          cwd: repoDir,
          worktree: false,
        });
        const turnWhileEnabled = await waitForCondition(async () => {
          const { jobs } = await client.factoryListJobs({ kind: "actor_turn", limit: 20 });
          return jobs.find((j) => j.payload.actorId === actor.id && j.status === "Completed");
        }, 10_000, "enabled actor turn completion");

        const initialDecisions = await client.factoryDecisionsList({ cwd: repoDir });
        const mesh = new MeshStore(path.join(repoDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000);
        const dStore = new DecisionStore(mesh, { id: "cert-agent", name: "cert-agent", kind: "agent" });
        const d1 = await dStore.raise({
          kind: "question",
          title: "Pick target?",
          options: [{ id: "staging", label: "Staging" }, { id: "prod", label: "Prod" }],
        });
        const d2 = await dStore.raise({
          kind: "question",
          title: "Cancel me?",
          input: "text",
        });

        const openDecisions = await client.factoryDecisionsList({ cwd: repoDir, status: "open" });
        const answered = await client.factoryDecisionsAnswer({
          cwd: repoDir,
          id: d1.id,
          answer: "staging",
          note: "cert verify",
        });
        const cancelled = await client.factoryDecisionsCancel({
          cwd: repoDir,
          id: d2.id,
          reason: "cert cancel",
        });

        await waitForCondition(() => {
          const topics = watchedEvents.map((ev) => ev.topic);
          return topics.includes("factory.decision.created") &&
            topics.includes("factory.decision.answered") &&
            topics.includes("factory.decision.cancelled") &&
            topics.includes("factory.job.completed") &&
            topics.includes("factory.actor_turn.completed")
            ? true
            : undefined;
        }, 10_000, "watched factory and decision events");

        const countBeforeUnwatch = watchedEvents.length;
        await client.factoryEventsUnwatch(watchSub.subscriptionId);
        const postUnwatchJob = await client.factoryEnqueueJob({
          prompt: "job-after-unwatch",
          cwd: repoDir,
          worktree: false,
        });
        await waitForCondition(async () => {
          const j = await client.factoryGetJob(postUnwatchJob.id);
          return j?.status === "Completed" ? j : undefined;
        }, 10_000, "post-unwatch job completion");
        await new Promise((resolve) => setTimeout(resolve, 120));

        const listedDecisionEvents = await client.factoryEventsList({
          topic: "factory.decision.*",
          limit: 50,
        });
        const decisionTopics = listedDecisionEvents.events.map((ev) => ev.topic);
        const allJobEvents = await client.factoryEventsList({
          topic: "factory.job.completed",
          limit: 50,
        });

        const passed =
          disabled.actor.enabled === false &&
          turnsWhileDisabled.length === 0 &&
          enabled.actor.enabled === true &&
          Boolean(enabledJob.id) &&
          turnWhileEnabled.status === "Completed" &&
          initialDecisions.decisions.length === 0 &&
          openDecisions.decisions.length === 2 &&
          answered.decision.status === "answered" &&
          cancelled.decision.status === "cancelled" &&
          decisionTopics.includes("factory.decision.created") &&
          decisionTopics.includes("factory.decision.answered") &&
          decisionTopics.includes("factory.decision.cancelled") &&
          allJobEvents.events.length >= 3 &&
          watchedEvents.length === countBeforeUnwatch;

        record(
          "ops.operator-control-plane-events-decisions-and-actor-toggle",
          passed,
          `disabledTurns=${turnsWhileDisabled.length} enabledTurn=${turnWhileEnabled.status} openDecisions=${openDecisions.decisions.length} decisionEvents=${decisionTopics.length} watchedBeforeUnwatch=${countBeforeUnwatch} watchedAfterUnwatch=${watchedEvents.length}`,
        );
        summary.controlPlane = {
          disabledTurns: turnsWhileDisabled.length,
          enabledActorTurnStatus: turnWhileEnabled.status,
          openDecisions: openDecisions.decisions.length,
          answeredStatus: answered.decision.status,
          cancelledStatus: cancelled.decision.status,
          watchedEventsBeforeUnwatch: countBeforeUnwatch,
          unwatchHeld: watchedEvents.length === countBeforeUnwatch,
        };
      } finally {
        client?.close();
        await server.close();
      }
    }

    return summary;
  } finally {
    for (const id of createdWorktreeIds) {
      await manager.cleanup(id, true).catch(() => undefined);
    }
    for (const [key, value] of Object.entries(prevTmp)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const runWave7Checks = async (tempRoot, record) => {
  const isolatedTmp = path.join(tempRoot, "w7-tmp");
  fs.mkdirSync(isolatedTmp, { recursive: true });
  const prevTmp = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = isolatedTmp;
  process.env.TMP = isolatedTmp;
  process.env.TEMP = isolatedTmp;

  const summary = {};
  try {
    // 1. Pool fairness under busy head-of-line saturation & per-repo circuit breaker isolation.
    {
      const dbPath = path.join(tempRoot, "w7-pool-breaker.sqlite");
      const store = await DaemonFactoryStore.open(dbPath);
      try {
        const now = 1_700_900_000_000;
        for (let i = 0; i < 40; i += 1) {
          store.enqueueJob(
            {
              kind: "prompt",
              pool: "pool-a",
              priority: 5,
              cwd: path.join(tempRoot, "repo-busy"),
              payload: { prompt: `busy-${i}` },
            },
            now + i,
          );
        }
        for (let i = 0; i < 4; i += 1) {
          store.enqueueJob(
            {
              kind: "prompt",
              pool: `pool-b-${i}`,
              priority: 1,
              cwd: path.join(tempRoot, "repo-ready"),
              payload: { prompt: `ready-${i}` },
            },
            now + 100 + i,
          );
        }
        const claimed = store.claimNextDueJobs(4, now + 1_000, new Set(["pool-a"]));
        const poolBCount = claimed.filter((job) => job.pool.startsWith("pool-b-")).length;

        const repoA = path.join(tempRoot, "w7-repo-a");
        const repoB = path.join(tempRoot, "w7-repo-b");
        const repoPolicy = {
          maxConsecutiveFailures: 2,
          maxWindowSpendUsd: 0,
          spendWindowMs: 3_600_000,
          maxTriggersPerWindow: 0,
          triggerWindowMs: 60_000,
          cooldownMs: 60_000,
        };
        const permissivePolicy = { ...repoPolicy, maxConsecutiveFailures: 10 };
        store.recordTriggerOutcome(`repo:${repoA}`, "failed", repoPolicy, now);
        const tripRes = store.recordTriggerOutcome(`repo:${repoA}`, "failed", repoPolicy, now + 1);
        const admA = store.enqueueTriggeredJob(
          {
            kind: "prompt",
            cwd: repoA,
            repoRoot: repoA,
            triggerSource: "schedule:a",
            payload: { prompt: "a" },
          },
          {
            scopeKey: "schedule:a",
            repoScopeKey: `repo:${repoA}`,
            globalPolicy: permissivePolicy,
            repoPolicy,
            scopePolicy: permissivePolicy,
          },
          now + 2,
        );
        const admB = store.enqueueTriggeredJob(
          {
            kind: "prompt",
            cwd: repoB,
            repoRoot: repoB,
            triggerSource: "schedule:b",
            payload: { prompt: "b" },
          },
          {
            scopeKey: "schedule:b",
            repoScopeKey: `repo:${repoB}`,
            globalPolicy: permissivePolicy,
            repoPolicy,
            scopePolicy: permissivePolicy,
          },
          now + 3,
        );

        const passed =
          claimed.length === 4 &&
          poolBCount === 4 &&
          Boolean(tripRes.tripped) &&
          !admA.enqueued &&
          admB.enqueued;
        record(
          "wave7_pool_fairness_and_per_repo_breaker",
          passed,
          `poolBClaimed=${poolBCount}/4 repoABlocked=${!admA.enqueued} repoBAllowed=${admB.enqueued}`,
        );
        summary.fairnessAndBreaker = {
          poolBCount,
          repoABlocked: !admA.enqueued,
          repoBAllowed: admB.enqueued,
        };
      } finally {
        store.close();
      }
    }

    // 2. Active decision sweep, GC session/WAL/log rotation/legacy pruning, healer & zero-LLM dirty_parent recovery, manifest sync & reload.
    {
      const baseDir = path.join(tempRoot, "w7-runtime");
      const agentDir = path.join(baseDir, "agent");
      const runtimeDir = path.join(baseDir, "run");
      const stateParent = path.join(baseDir, "state");
      const stateDir = path.join(stateParent, DAEMON_STATE_SCHEMA_VERSION);
      const repoDir = path.join(baseDir, "repo-main");
      const secondRepoDir = path.join(baseDir, "repo-second");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.mkdirSync(runtimeDir, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(secondRepoDir, { recursive: true });
      fs.mkdirSync(path.join(stateParent, "legacy-v0"), { recursive: true });
      fs.writeFileSync(path.join(stateParent, "legacy-v0", "stale.txt"), "stale", "utf8");
      initGitRepo(repoDir, {
        "app.mjs": "export const v = 1;\n",
        "notes.txt": "baseline\n",
      });
      initGitRepo(secondRepoDir, {
        "readme.txt": "second\n",
      });
      fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, ".pi", "factory.json"),
        `${JSON.stringify(
          {
            version: 1,
            schedules: [
              {
                id: "nightly-check",
                name: "nightly-check",
                kind: "cron",
                cronExpr: "0 0 * * *",
                jobKind: "prompt",
                cwd: ".",
                payload: { prompt: "nightly", worktree: false },
                enabled: false,
              },
            ],
            actors: [
              {
                id: "repo-watcher",
                name: "repo-watcher",
                cwd: ".",
                definition: {
                  instructions: "Watch repo events.",
                  topics: ["factory.job.completed"],
                  timeoutMs: 10_000,
                },
                enabled: false,
              },
            ],
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(repoDir, ".pi", "fabric.json"),
        `${JSON.stringify({ agents: { codingPipeline: { defaultAutoRebase: false } } })}\n`,
        "utf8",
      );

      // Seed an aged terminal session row and an actor row before server boots.
      const preIndex = await DaemonIndexDb.open(path.join(stateDir, "index.sqlite"));
      const oldTs = Date.now() - 2 * 24 * 60 * 60 * 1_000;
      preIndex.upsert({
        id: "w7-old-session",
        shardId: 0,
        durableId: "dur-w7-old-session",
        kind: "session",
        name: "old-session",
        cwd: repoDir,
        status: "completed",
        fullCodeMode: true,
        turns: 1,
        toolCalls: 0,
        createdAt: oldTs,
        updatedAt: oldTs,
      });
      preIndex.upsert({
        id: "actor:keep-me",
        shardId: 0,
        durableId: "dur-actor-keep-me",
        kind: "actor",
        name: "keep-actor",
        cwd: repoDir,
        status: "completed",
        fullCodeMode: true,
        turns: 1,
        toolCalls: 0,
        createdAt: oldTs,
        updatedAt: oldTs,
      });
      preIndex.close();

      let llmCalls = 0;
      let turnStep = 0;
      const models = createModels();
      const faux = fauxProvider({
        provider: "offline",
        models: [{ id: "fast", reasoning: true, input: ["text"] }],
        tokensPerSecond: 100_000,
      });
      models.setProvider(faux.provider);
      faux.setResponses(
        Array.from({ length: 24 }, () => () => {
          turnStep += 1;
          if (turnStep === 1) {
            llmCalls += 1;
            return fauxAssistantMessage(
              [
                fauxToolCall("fabric_exec", {
                  code: 'return await pi.write({ path: "app.mjs", content: "export const v = 2;\\n" });',
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          llmCalls += 1;
          return fauxAssistantMessage("done");
        }),
      );

      const reloadCodes = [];
      const server = await FabricDaemonServer.start({
        agentDir,
        runtimeDir,
        stateDir,
        buildHash: "certw7",
        maxShards: 1,
        idleExitMs: 0,
        inProcessShards: true,
        factoryDecisionSweepIntervalMs: 40,
        factoryAutoGcLogMaxBytes: 512,
        factoryHealerEnabled: true,
        factoryHealerAllowLlm: false,
        factoryHealerMaxDeterministicAttempts: 3,
        factoryHealerBaseRetryDelayMs: 50,
        onReloadRequested: (code) => {
          reloadCodes.push(code);
        },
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
      });
      let client;
      try {
        client = await FabricDaemonClient.connectExisting({
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "certw7",
        });
        if (!client) throw new Error("Failed to connect Wave 7 client");

        // 2a. Watch repo manifests & verify fail-closed bad JSON rejection.
        const watchRes = await client.factoryReposWatch(repoDir);
        await client.factoryReposWatch(secondRepoDir);
        const schedulesAfterWatch = (await client.factoryListSchedules()).schedules;
        const actorsAfterWatch = (await client.factoryListActors()).actors;

        fs.writeFileSync(path.join(repoDir, ".pi", "factory.json"), "{ invalid json", "utf8");
        const badSyncRes = await client.factoryReposSync(repoDir);
        const repoAfterBad = (await client.factoryReposList()).repos.find((r) => r.repoRoot === repoDir);
        const schedulesAfterBad = (await client.factoryListSchedules()).schedules;
        const badFailedClosed =
          badSyncRes.results[0]?.synced === false &&
          Boolean(repoAfterBad?.lastError) &&
          schedulesAfterBad.length === schedulesAfterWatch.length;

        await client.factoryReposUnwatch(secondRepoDir);

        // 2b. Raise expiring decision directly in mesh without polling readers, expect active sweep + cross-repo list.
        const dStore = new DecisionStore(
          new MeshStore(path.join(repoDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
          { id: "cert-w7-agent", name: "cert-w7-agent", kind: "agent" },
        );
        const dec = await dStore.raise({
          kind: "question",
          title: "Cert expiring decision",
          deadline: Date.now() + 90,
          onExpire: "cancel",
        });
        const expiredEvent = await waitForCondition(async () => {
          const { events } = await client.factoryEventsList({ topic: "factory.decision.expired", limit: 10 });
          return events.find((e) => e.payload.id === dec.id);
        }, 8_000, "active decision expiry sweep");

        // 2c. Oversized daemon.log + GC check (prune sessions, WAL checkpoint, log rotation, legacy dirs, gc event).
        fs.mkdirSync(path.dirname(server.paths.logPath), { recursive: true });
        fs.writeFileSync(
          server.paths.logPath,
          Array.from({ length: 40 }, (_, i) => `log-line-${i} ${"x".repeat(40)}`).join("\n") + "\n",
          "utf8",
        );
        const gcRes = await client.gc({
          olderThanDays: 1,
          pruneTerminalSessions: true,
          checkpointWal: true,
          rotateLog: true,
          pruneLegacyDirs: true,
        });
        const logTail = readLogTail(`${server.paths.logPath}.1`, 5);
        const gcEvent = await waitForCondition(async () => {
          const { events } = await client.factoryEventsList({ topic: "factory.gc.completed", limit: 10 });
          return events[0];
        }, 5_000, "factory.gc.completed event");

        const gcPassed =
          Boolean(expiredEvent) &&
          (gcRes.prunedSessions ?? 0) >= 1 &&
          gcRes.walCheckpointed === true &&
          gcRes.logRotated === true &&
          gcRes.prunedLegacyDirs.length === 1 &&
          fs.existsSync(`${server.paths.logPath}.1`) &&
          logTail.split("\n").length === 5 &&
          Boolean(gcEvent);

        record(
          "wave7_active_decision_sweep_and_gc_hygiene",
          gcPassed,
          `expiredDec=${Boolean(expiredEvent)} prunedSessions=${gcRes.prunedSessions ?? 0} wal=${Boolean(gcRes.walCheckpointed)} logRotated=${Boolean(gcRes.logRotated)} legacy=${gcRes.prunedLegacyDirs.length}`,
        );
        summary.sweepAndGc = {
          expiredEventId: expiredEvent?.payload?.id,
          prunedSessions: gcRes.prunedSessions ?? 0,
          walCheckpointed: Boolean(gcRes.walCheckpointed),
          logRotated: Boolean(gcRes.logRotated),
          legacyRemoved: gcRes.prunedLegacyDirs.length,
        };

        // 2d. Verified healer decision matrix + zero-LLM dirty_parent live worktree heal.
        const dSuppress = decideDaemonFactoryHealer({
          trigger: "DirtyParent",
          isHealerJob: true,
          deterministicAttempts: 0,
          maxDeterministicAttempts: 3,
          llmAttempts: 0,
          maxLlmAttempts: 1,
          allowLlmHeal: true,
          breakerOpen: false,
        });
        const dDirtyRetry = decideDaemonFactoryHealer({
          trigger: "DirtyParent",
          isHealerJob: false,
          deterministicAttempts: 0,
          maxDeterministicAttempts: 3,
          llmAttempts: 0,
          maxLlmAttempts: 1,
          allowLlmHeal: false,
          breakerOpen: false,
        });
        const dCodeEsc = decideDaemonFactoryHealer({
          trigger: "DeadLetterCode",
          isHealerJob: false,
          deterministicAttempts: 0,
          maxDeterministicAttempts: 3,
          llmAttempts: 0,
          maxLlmAttempts: 1,
          allowLlmHeal: false,
          breakerOpen: false,
        });
        const dCodeLlm = decideDaemonFactoryHealer({
          trigger: "DeadLetterCode",
          isHealerJob: false,
          deterministicAttempts: 0,
          maxDeterministicAttempts: 3,
          llmAttempts: 0,
          maxLlmAttempts: 1,
          allowLlmHeal: true,
          breakerOpen: false,
        });

        // Dirty tracked file in parent triggers dirty_parent park when worktree finishes.
        fs.writeFileSync(path.join(repoDir, "notes.txt"), "uncommitted-parent-edit\n", "utf8");
        const job = await client.factoryEnqueueJob({
          kind: "prompt",
          prompt: "update app.mjs",
          cwd: repoDir,
          worktree: true,
          autoCommit: true,
          autoMerge: { cleanup: true, parkOnDirtyParent: true },
        });
        await waitForCondition(async () => {
          const { events } = await client.factoryEventsList({ topic: "factory.worktree.parked", limit: 20 });
          return events.find((e) => e.jobId === job.id && e.payload.parkReason === "dirty_parent");
        }, 15_000, "dirty_parent park event");
        const llmCallsAtPark = llmCalls;

        // Clean parent -> healer automatically retries deterministic merge with zero LLM calls.
        runGit(repoDir, ["checkout", "--", "notes.txt"]);
        const healedJob = await waitForCondition(async () => {
          const cur = await client.factoryGetJob(job.id);
          return cur?.mergeOutcome === "merged" ? cur : undefined;
        }, 10_000, "zero-LLM dirty_parent auto-heal");
        const healerEvents = (await client.factoryEventsList({ topic: "factory.healer.action", limit: 20 })).events;
        const appContentAfterHeal = fs.readFileSync(path.join(repoDir, "app.mjs"), "utf8");

        const healerPassed =
          dSuppress.action === "SuppressRecursive" &&
          !dSuppress.usesLlm &&
          dDirtyRetry.action === "RetryDeterministic" &&
          !dDirtyRetry.usesLlm &&
          dCodeEsc.action === "EscalateDecision" &&
          !dCodeEsc.usesLlm &&
          dCodeLlm.action === "EnqueueLlmHeal" &&
          dCodeLlm.usesLlm &&
          llmCalls === llmCallsAtPark &&
          healedJob.mergeOutcome === "merged" &&
          appContentAfterHeal.includes("export const v = 2;") &&
          healerEvents.some((e) => e.payload.action === "RetryDeterministic");

        record(
          "wave7_verified_healer_and_zero_llm_recovery",
          healerPassed,
          `llmCallsAtPark=${llmCallsAtPark} llmCallsAfterHeal=${llmCalls} mergeOutcome=${healedJob.mergeOutcome} healerEvents=${healerEvents.length}`,
        );
        summary.healer = {
          llmCallsBefore: llmCallsAtPark,
          llmCallsAfter: llmCalls,
          zeroExtraLlmCalls: llmCalls === llmCallsAtPark,
          mergeOutcome: healedJob.mergeOutcome,
          healerActions: healerEvents.length,
        };

        // 2e. Repo manifest watch/sync fail-closed + daemon.reload exit 75.
        const reloadRes = await client.reload();
        await waitForCondition(() => (reloadCodes.length > 0 ? reloadCodes[0] : undefined), 5_000, "reload exit code 75");

        const unwatchCleanupStore = await DaemonFactoryStore.open(path.join(tempRoot, "w7-unwatch-unit.sqlite"));
        try {
          reconcileRepoManifest(unwatchCleanupStore, secondRepoDir);
          removeRepoManifestEntries(unwatchCleanupStore, secondRepoDir);
        } finally {
          unwatchCleanupStore.close();
        }
        const logRotatedHelper = rotateLogFileIfNeeded(path.join(tempRoot, "nonexistent.log"), 100);

        const repoReloadPassed =
          watchRes.sync.synced === true &&
          watchRes.sync.schedulesUpserted === 1 &&
          watchRes.sync.actorsUpserted === 1 &&
          actorsAfterWatch.length >= 1 &&
          badFailedClosed &&
          reloadRes.reloading === true &&
          reloadRes.exitCode === DAEMON_RELOAD_EXIT_CODE &&
          reloadCodes[0] === DAEMON_RELOAD_EXIT_CODE &&
          logRotatedHelper === false;

        record(
          "wave7_repo_manifest_and_supervised_reload",
          repoReloadPassed,
          `schedulesUpserted=${watchRes.sync.schedulesUpserted} badFailedClosed=${badFailedClosed} reloadExit=${reloadCodes[0]}`,
        );
        summary.repoAndReload = {
          schedulesUpserted: watchRes.sync.schedulesUpserted,
          actorsUpserted: watchRes.sync.actorsUpserted,
          badFailedClosed,
          reloadExitCode: reloadCodes[0],
        };
      } finally {
        client?.close();
        await server.close();
      }
    }

    return summary;
  } finally {
    for (const [key, value] of Object.entries(prevTmp)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

export const runFactoryGateCert = async () => {
  const tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-factory-cert-")),
  );
  const checks = [];
  const record = (id, passed, evidence = "") => {
    checks.push({ id, passed: Boolean(passed), evidence });
  };

  try {
    const oracle = await runOracleChecks(tempRoot, record);
    const sandbox = await runSandboxChecks(tempRoot, record);
    const breaker = await runBreakerAndSpendChecks(tempRoot, record);
    const worktree = await runWorktreeSpeculativeMergeChecks(tempRoot, record);
    const dag = await runDagLifecycleChecks(tempRoot, record);
    const worktreeBwrapAndGc = await runWorktreeBwrapAndGcChecks(tempRoot, record);
    const rssBackpressure = await runRssBackpressureChecks(tempRoot, record);
    const wave5 = await runWave5Checks(tempRoot, record);
    const wave6 = await runWave6Checks(tempRoot, record);
    const wave7 = await runWave7Checks(tempRoot, record);

    const evaluation = {
      passed: checks.every((entry) => entry.passed),
      checks,
      failed: checks.filter((entry) => !entry.passed).map((entry) => entry.id),
    };

    return {
      kind: "pi-fabric.factory-gate-certification",
      version: 1,
      evidence: {
        oracle: {
          tamperedDetected: oracle.tamperedReport.tampered,
          cleanAllowed: !oracle.cleanReport.tampered,
        },
        sandbox,
        breaker,
        worktree,
        dag,
        worktreeBwrapAndGc,
        rssBackpressure,
        wave5,
        wave6,
        wave7,
      },
      evaluation,
    };
  } finally {
    resetVerifySandboxProbeCache();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
};

export const formatFactoryGateHumanReport = (report) => {
  const lines = [
    `Factory gate certification (v${report.version}; sandbox=${report.evidence?.sandbox?.measuredBackend ?? "unknown"})`,
  ];
  for (const entry of report.evaluation.checks) {
    lines.push(
      `  ${entry.passed ? "PASS" : "FAIL"} ${entry.id}${entry.evidence ? ` — ${entry.evidence}` : ""}`,
    );
  }
  lines.push(report.evaluation.passed ? "  PASS" : "  FAIL");
  return lines.join("\n");
};

const isMain =
  process.argv[1] !== undefined &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const report = await runFactoryGateCert();
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const jsonFlagIndex = process.argv.indexOf("--json");
    if (jsonFlagIndex >= 0) {
      const nextArg = process.argv[jsonFlagIndex + 1];
      if (nextArg && !nextArg.startsWith("-")) {
        fs.writeFileSync(nextArg, json, "utf8");
      }
      process.stdout.write(json);
    } else {
      process.stdout.write(`${formatFactoryGateHumanReport(report)}\n\n${json}`);
    }
    if (!report.evaluation.passed) {
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(
      `Factory gate certification failed to execute: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
