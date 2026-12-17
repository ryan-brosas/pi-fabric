#!/usr/bin/env bun
// Offline deterministic certification of Wave 1 & Wave 2 factory gate and breaker invariants.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectOracleTampering,
  executeVerifyProcess,
  resetVerifySandboxProbeCache,
  resolveVerifySandbox,
} from "../../src/agents/verify-security.js";
import { WorktreeManager } from "../../src/agents/worktree-manager.js";
import { DaemonFactoryEngine } from "../../src/daemon/factory-engine.js";
import { DaemonFactoryStore } from "../../src/daemon/factory-store.js";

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
