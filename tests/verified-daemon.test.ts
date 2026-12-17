import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import { toTla } from "gdp-wired/tla";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { defineExtension, MemoryStorage } from "@earendil-works/pi-durable";
import { approvalChart, daemonKernels, idleChart, uiPromptChart } from "../proofs/daemon.js";
import { AgentManager } from "../src/agents/manager.js";
import { registerAgentRunner } from "../src/agents/runner-registry.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import {
  FabricDaemonClient,
  FabricDaemonServer,
  setSharedDaemonRunnerFactory,
} from "../src/daemon.js";
import {
  decideDaemonAuth,
  decideDaemonCircuitBreaker,
  decideDaemonFactoryCascadeRetry,
  decideDaemonFactoryDag,
  decideDaemonFactoryHealer,
  decideDaemonMergeAutoRebase,
  decideDaemonMergeQueue,
  decideDaemonShardRoute,
  decideSharedDaemonEligibility,
  defaultRssLowWatermark,
  stepDaemonApproval,
  stepDaemonCircuitBreaker,
  stepDaemonFactoryJob,
  stepDaemonIdle,
  stepDaemonRssBackpressure,
  stepDaemonUiPrompt,
  stepDaemonVerifyGate,
  type VerifiedFactoryDagDecision,
  type VerifiedFactoryDagInput,
  type VerifiedIdleState,
} from "../src/verified/daemon.js";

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

describe("Verified daemon policy kernels (src/verified/daemon.ts)", () => {
  it("enforces launchWrapper non-bypass, external runner dominance, and mode precedence", () => {
    const base = {
      configuredMode: "auto" as const,
      envOverride: "none" as const,
      runnerIsDurable: true,
      transportEligible: true,
      hasLaunchWrapper: false,
      hasCustomWorkerPath: false,
      hasExternalRunner: false,
      durableWorkerRecovery: false,
      durableWorkerSession: false,
      hasChildSkills: false,
      hasSessionPins: false,
      extensionsEnabled: true,
      hasThirdPartyExtensions: false,
      autoStart: true,
      liveOwnerPresent: false,
    };

    expect(decideSharedDaemonEligibility(base)).toEqual({ effectiveMode: "auto", useSharedDaemon: true });

    // launchWrapper MUST NEVER be bypassed — even in mode: "always" + envOverride: "always"!
    expect(
      decideSharedDaemonEligibility({
        ...base,
        configuredMode: "always",
        envOverride: "always",
        hasLaunchWrapper: true,
      }),
    ).toEqual({ effectiveMode: "always", useSharedDaemon: false });

    // External runner registered via registerAgentRunner MUST ALWAYS take precedence!
    expect(
      decideSharedDaemonEligibility({
        ...base,
        configuredMode: "always",
        hasExternalRunner: true,
      }),
    ).toEqual({ effectiveMode: "always", useSharedDaemon: false });

    // Env override wins over configured mode.
    expect(
      decideSharedDaemonEligibility({
        ...base,
        configuredMode: "always",
        envOverride: "off",
      }),
    ).toEqual({ effectiveMode: "off", useSharedDaemon: false });

    // Auto mode without autoStart requires a live daemon owner.
    expect(decideSharedDaemonEligibility({ ...base, autoStart: false, liveOwnerPresent: false }).useSharedDaemon).toBe(false);
    expect(decideSharedDaemonEligibility({ ...base, autoStart: false, liveOwnerPresent: true }).useSharedDaemon).toBe(true);
    // Auto mode admits child skills when all other guards hold.
    expect(decideSharedDaemonEligibility({ ...base, hasChildSkills: true }).useSharedDaemon).toBe(true);
  });

  it("enforces shard routing bounds, softLimit pressure, and fails closed on invalid inputs", () => {
    // Under softLimit: reuse least-loaded open shard.
    expect(
      decideDaemonShardRoute({
        maxShards: 8,
        openShards: 1,
        softLimit: 250,
        leastLoadedShard: 0,
        leastLoadedCount: 10,
      }),
    ).toEqual({ valid: true, selectedShard: 0, openNewShard: false });

    // At softLimit with room under maxShards: open next shard.
    expect(
      decideDaemonShardRoute({
        maxShards: 8,
        openShards: 1,
        softLimit: 250,
        leastLoadedShard: 0,
        leastLoadedCount: 250,
      }),
    ).toEqual({ valid: true, selectedShard: 1, openNewShard: true });

    // At maxShards: never exceed maxShards, reuse least loaded.
    expect(
      decideDaemonShardRoute({
        maxShards: 8,
        openShards: 8,
        softLimit: 250,
        leastLoadedShard: 3,
        leastLoadedCount: 500,
      }),
    ).toEqual({ valid: true, selectedShard: 3, openNewShard: false });

    // Explicit out-of-range or negative shard fails closed.
    expect(
      decideDaemonShardRoute({
        maxShards: 4,
        openShards: 1,
        softLimit: 10,
        requestedShard: 4,
        leastLoadedShard: 0,
        leastLoadedCount: 0,
      }).valid,
    ).toBe(false);
    expect(
      decideDaemonShardRoute({
        maxShards: 4,
        openShards: 1,
        softLimit: 10,
        requestedShard: -1,
        leastLoadedShard: 0,
        leastLoadedCount: 0,
      }).valid,
    ).toBe(false);
    expect(
      decideDaemonShardRoute({
        maxShards: 0,
        openShards: 0,
        softLimit: 10,
        leastLoadedShard: 0,
        leastLoadedCount: 0,
      }).valid,
    ).toBe(false);
    expect(
      decideDaemonShardRoute({
        maxShards: Number.NaN,
        openShards: 1,
        softLimit: 10,
        requestedShard: -1,
        leastLoadedShard: 0,
        leastLoadedCount: 0,
      }).valid,
    ).toBe(false);
  });

  it("enforces IPC auth handshake and closing refusals", () => {
    expect(
      decideDaemonAuth({ authenticated: false, isHello: false, protocolMatches: true, tokenMatches: true, closing: false }),
    ).toEqual({ allowed: false, nextAuthenticated: false, closeConnection: false });

    expect(
      decideDaemonAuth({ authenticated: false, isHello: true, protocolMatches: true, tokenMatches: false, closing: false }),
    ).toEqual({ allowed: false, nextAuthenticated: false, closeConnection: true });

    expect(
      decideDaemonAuth({ authenticated: false, isHello: true, protocolMatches: false, tokenMatches: true, closing: false }),
    ).toEqual({ allowed: false, nextAuthenticated: false, closeConnection: true });

    expect(
      decideDaemonAuth({ authenticated: false, isHello: true, protocolMatches: true, tokenMatches: true, closing: false }),
    ).toEqual({ allowed: true, nextAuthenticated: true, closeConnection: false });

    expect(
      decideDaemonAuth({ authenticated: true, isHello: false, protocolMatches: true, tokenMatches: true, closing: true }),
    ).toEqual({ allowed: false, nextAuthenticated: false, closeConnection: true });
  });

  it("enforces approval statechart dominance and terminal finality", () => {
    // writeDenied always blocks even if approvalMode is ask.
    expect(
      stepDaemonApproval("None", { type: "Request", writeDenied: true, requiresApproval: true, isNested: false }),
    ).toEqual({ phase: "Denied", action: "Block" });

    // Top-level mutating call parks; nested call passes through.
    expect(
      stepDaemonApproval("None", { type: "Request", writeDenied: false, requiresApproval: true, isNested: false }),
    ).toEqual({ phase: "Pending", action: "Park" });
    expect(
      stepDaemonApproval("None", { type: "Request", writeDenied: false, requiresApproval: true, isNested: true }),
    ).toEqual({ phase: "Approved", action: "Allow" });

    // Pending -> Denied / Expired are terminal and cannot be reopened by a late Approve!
    const denied = stepDaemonApproval("Pending", { type: "Deny" });
    expect(denied).toEqual({ phase: "Denied", action: "Block" });
    expect(stepDaemonApproval(denied.phase, { type: "Approve" })).toEqual({ phase: "Denied", action: "Noop" });

    const expired = stepDaemonApproval("Pending", { type: "Expire" });
    expect(expired).toEqual({ phase: "Expired", action: "Block" });
    expect(stepDaemonApproval(expired.phase, { type: "Approve" })).toEqual({ phase: "Expired", action: "Noop" });
  });

  it("enforces coordinator idle-exit lifecycle statechart invariants", () => {
    let state: VerifiedIdleState = { phase: "Running", clients: 0, activeRuns: 0, factoryPins: 0, idleSince: 0 };

    // Client connect prevents idle arming or exit.
    let res = stepDaemonIdle(5_000, state, { type: "ClientConnect" });
    state = res.next;
    expect(state).toEqual({ phase: "Running", clients: 1, activeRuns: 0, factoryPins: 0, idleSince: 0 });
    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 100_000 });
    expect(res.shouldClose).toBe(false);
    expect(res.next.phase).toBe("Running");

    // Disconnect -> Tick arms idle -> Tick before deadline stays armed -> Tick at deadline closes.
    state = stepDaemonIdle(5_000, state, { type: "ClientDisconnect" }).next;
    expect(state.clients).toBe(0);
    // Extra disconnect never underflows.
    expect(stepDaemonIdle(5_000, state, { type: "ClientDisconnect" }).next.clients).toBe(0);

    // Factory pins prevent idle arming or closing even with zero clients and active runs.
    state = stepDaemonIdle(5_000, state, { type: "SetFactoryPins", pins: 1 }).next;
    expect(state.factoryPins).toBe(1);
    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 100_000 });
    expect(res.shouldClose).toBe(false);
    expect(res.next.phase).toBe("Running");
    state = stepDaemonIdle(5_000, state, { type: "SetFactoryPins", pins: 0 }).next;

    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 10_000 });
    state = res.next;
    expect(res.shouldClose).toBe(false);
    expect(state).toEqual({ phase: "IdleArmed", clients: 0, activeRuns: 0, factoryPins: 0, idleSince: 10_000 });

    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 14_999 });
    state = res.next;
    expect(res.shouldClose).toBe(false);
    expect(state.phase).toBe("IdleArmed");

    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 15_000 });
    state = res.next;
    expect(res.shouldClose).toBe(true);
    expect(state.phase).toBe("Closing");

    // Closing is strictly final: new ClientConnect cannot reopen it.
    res = stepDaemonIdle(5_000, state, { type: "ClientConnect" });
    expect(res.next.phase).toBe("Closing");
    expect(res.shouldClose).toBe(false);

    // idleExitMs == 0 never auto-closes on Tick.
    const noExit = stepDaemonIdle(0, { phase: "Running", clients: 0, activeRuns: 0, factoryPins: 0, idleSince: 0 }, { type: "Tick", now: 999_999 });
    expect(noExit.shouldClose).toBe(false);
    expect(noExit.next.phase).toBe("Running");
  });

  it("enforces durable factory job lifecycle statechart invariants", () => {
    // Happy path: Queued -> Claimed -> Running -> Completed (terminal).
    const claimed = stepDaemonFactoryJob(2, { phase: "Queued", attempts: 0 }, { type: "Claim" });
    expect(claimed).toEqual({ next: { phase: "Claimed", attempts: 0 }, action: "Noop" });
    const running = stepDaemonFactoryJob(2, claimed.next, { type: "Start" });
    expect(running).toEqual({ next: { phase: "Running", attempts: 0 }, action: "Dispatch" });
    const done = stepDaemonFactoryJob(2, running.next, { type: "Complete" });
    expect(done).toEqual({ next: { phase: "Completed", attempts: 0 }, action: "RecordComplete" });
    expect(stepDaemonFactoryJob(2, done.next, { type: "Cancel" })).toEqual({
      next: { phase: "Completed", attempts: 0 },
      action: "Noop",
    });

    // Retry path & dead-lettering at maxAttempts.
    const firstFail = stepDaemonFactoryJob(2, running.next, { type: "Fail" });
    expect(firstFail).toEqual({ next: { phase: "RetryWait", attempts: 1 }, action: "ScheduleRetry" });
    const requeued = stepDaemonFactoryJob(2, firstFail.next, { type: "RequeueDue" });
    expect(requeued).toEqual({ next: { phase: "Queued", attempts: 1 }, action: "Noop" });
    const claimed2 = stepDaemonFactoryJob(2, requeued.next, { type: "Claim" });
    const secondFail = stepDaemonFactoryJob(2, claimed2.next, { type: "Fail" });
    expect(secondFail).toEqual({ next: { phase: "DeadLetter", attempts: 2 }, action: "DeadLetter" });
    // DeadLetter cannot be re-claimed directly.
    expect(stepDaemonFactoryJob(2, secondFail.next, { type: "Claim" })).toEqual({
      next: { phase: "DeadLetter", attempts: 2 },
      action: "Noop",
    });

    // Crash recovery advances attempts just like Fail.
    expect(stepDaemonFactoryJob(2, { phase: "Running", attempts: 1 }, { type: "Recover" })).toEqual({
      next: { phase: "DeadLetter", attempts: 2 },
      action: "DeadLetter",
    });
  });

  it("enforces interactive UI prompt statechart invariants (headless fail-closed, owner-only answer, disconnect abort, finality)", () => {
    // Headless conversation (no interactive watcher) NEVER parks!
    expect(stepDaemonUiPrompt("None", { type: "Request", hasInteractiveClient: false })).toEqual({
      phase: "Cancelled",
      action: "Abort",
    });

    // Interactive conversation dispatches to Pending.
    expect(stepDaemonUiPrompt("None", { type: "Request", hasInteractiveClient: true })).toEqual({
      phase: "Pending",
      action: "Dispatch",
    });

    // Mismatched client cannot hijack Answer, Cancel, or ClientDisconnect.
    expect(stepDaemonUiPrompt("Pending", { type: "Answer", clientMatches: false })).toEqual({
      phase: "Pending",
      action: "Noop",
    });
    expect(stepDaemonUiPrompt("Pending", { type: "Cancel", clientMatches: false })).toEqual({
      phase: "Pending",
      action: "Noop",
    });
    expect(stepDaemonUiPrompt("Pending", { type: "ClientDisconnect", clientMatches: false })).toEqual({
      phase: "Pending",
      action: "Noop",
    });

    // Owner Answer resolves and terminal state rejects any further events.
    const resolved = stepDaemonUiPrompt("Pending", { type: "Answer", clientMatches: true });
    expect(resolved).toEqual({ phase: "Resolved", action: "Complete" });
    expect(stepDaemonUiPrompt(resolved.phase, { type: "Cancel", clientMatches: true })).toEqual({ phase: "Resolved", action: "Noop" });
    expect(stepDaemonUiPrompt(resolved.phase, { type: "ClientDisconnect", clientMatches: true })).toEqual({
      phase: "Resolved",
      action: "Noop",
    });

    // Owner disconnect, Cancel, and Timeout all abort Pending to terminal Cancelled.
    const disc = stepDaemonUiPrompt("Pending", { type: "ClientDisconnect", clientMatches: true });
    expect(disc).toEqual({ phase: "Cancelled", action: "Abort" });
    expect(stepDaemonUiPrompt(disc.phase, { type: "Answer", clientMatches: true })).toEqual({
      phase: "Cancelled",
      action: "Noop",
    });
    expect(stepDaemonUiPrompt("Pending", { type: "Timeout" })).toEqual({ phase: "Cancelled", action: "Abort" });
    expect(stepDaemonUiPrompt("Pending", { type: "Cancel", clientMatches: true })).toEqual({ phase: "Cancelled", action: "Abort" });
  });

  it("enforces verify gate fix-round cap and terminal finality", () => {
    const passFast = stepDaemonVerifyGate(2, { phase: "Idle", fixRounds: 0 }, { type: "Evaluate", hasVerify: false, passed: false });
    expect(passFast).toEqual({ next: { phase: "Passed", fixRounds: 0 }, action: "SettlePass" });

    const start = stepDaemonVerifyGate(2, { phase: "Idle", fixRounds: 0 }, { type: "Evaluate", hasVerify: true, passed: false });
    expect(start).toEqual({ next: { phase: "Verifying", fixRounds: 0 }, action: "Noop" });

    const r1 = stepDaemonVerifyGate(2, start.next, { type: "Evaluate", hasVerify: true, passed: false });
    expect(r1).toEqual({ next: { phase: "Repairing", fixRounds: 1 }, action: "DispatchFix" });

    const v2 = stepDaemonVerifyGate(2, r1.next, { type: "RepairDone" });
    expect(v2).toEqual({ next: { phase: "Verifying", fixRounds: 1 }, action: "Noop" });

    const r2 = stepDaemonVerifyGate(2, v2.next, { type: "Evaluate", hasVerify: true, passed: false });
    expect(r2).toEqual({ next: { phase: "Repairing", fixRounds: 2 }, action: "DispatchFix" });

    const v3 = stepDaemonVerifyGate(2, r2.next, { type: "RepairDone" });
    const exhausted = stepDaemonVerifyGate(2, v3.next, { type: "Evaluate", hasVerify: true, passed: false });
    expect(exhausted).toEqual({ next: { phase: "Failed", fixRounds: 2 }, action: "SettleFail" });
    expect(stepDaemonVerifyGate(2, exhausted.next, { type: "Evaluate", hasVerify: true, passed: true })).toEqual({
      next: { phase: "Failed", fixRounds: 2 },
      action: "Noop",
    });

    // Tampered oracle cannot settle Passed even when command reports passed: true.
    expect(
      stepDaemonVerifyGate(2, { phase: "Verifying", fixRounds: 0 }, { type: "Evaluate", hasVerify: true, passed: true, oracleTampered: true }),
    ).toEqual({
      next: { phase: "Repairing", fixRounds: 1 },
      action: "DispatchFix",
    });
    expect(
      stepDaemonVerifyGate(2, { phase: "Verifying", fixRounds: 2 }, { type: "Evaluate", hasVerify: true, passed: true, oracleTampered: true }),
    ).toEqual({
      next: { phase: "Failed", fixRounds: 2 },
      action: "SettleFail",
    });
    // Untampered pass (explicit or omitted default false) settles Passed.
    expect(
      stepDaemonVerifyGate(2, { phase: "Verifying", fixRounds: 0 }, { type: "Evaluate", hasVerify: true, passed: true, oracleTampered: false }),
    ).toEqual({
      next: { phase: "Passed", fixRounds: 0 },
      action: "SettlePass",
    });
    expect(
      stepDaemonVerifyGate(2, { phase: "Verifying", fixRounds: 0 }, { type: "Evaluate", hasVerify: true, passed: true }),
    ).toEqual({
      next: { phase: "Passed", fixRounds: 0 },
      action: "SettlePass",
    });
  });

  it("enforces fail-closed worktree merge queue admission precedence", () => {
    const clean = {
      hasLease: true,
      worktreeDirty: false,
      autoCommit: false,
      parentTrackedDirty: false,
      dryRun: false,
      hasConflicts: false,
      ffOnlyDiverged: false,
    };
    expect(decideDaemonMergeQueue(clean)).toEqual({ action: "MergeReady" });
    expect(decideDaemonMergeQueue({ ...clean, hasLease: false, parentTrackedDirty: true })).toEqual({
      action: "RejectMissingLease",
    });
    expect(decideDaemonMergeQueue({ ...clean, worktreeDirty: true, autoCommit: false })).toEqual({
      action: "RejectWorktreeDirty",
    });
    expect(decideDaemonMergeQueue({ ...clean, worktreeDirty: true, autoCommit: true })).toEqual({
      action: "AutoCommitThenMerge",
    });
    expect(decideDaemonMergeQueue({ ...clean, parentTrackedDirty: true })).toEqual({
      action: "ParkParentDirty",
    });
    expect(decideDaemonMergeQueue({ ...clean, dryRun: true, parentTrackedDirty: true })).toEqual({
      action: "DryRunOk",
    });
    expect(decideDaemonMergeQueue({ ...clean, hasConflicts: true, dryRun: true })).toEqual({
      action: "ParkConflicts",
    });
    expect(decideDaemonMergeQueue({ ...clean, ffOnlyDiverged: true, hasConflicts: true })).toEqual({
      action: "ParkDiverged",
    });

    // Post-merge verification failure parks ahead of dryRun and parentTrackedDirty, behind conflicts.
    expect(
      decideDaemonMergeQueue({
        ...clean,
        requiresPostMergeVerify: true,
        postMergeVerifyPassed: false,
        dryRun: true,
        parentTrackedDirty: true,
      }),
    ).toEqual({ action: "ParkPostMergeVerifyFailed" });
    expect(
      decideDaemonMergeQueue({
        ...clean,
        requiresPostMergeVerify: true,
        postMergeVerifyPassed: false,
        hasConflicts: true,
      }),
    ).toEqual({ action: "ParkConflicts" });
    expect(
      decideDaemonMergeQueue({
        ...clean,
        requiresPostMergeVerify: true,
        postMergeVerifyPassed: true,
      }),
    ).toEqual({ action: "MergeReady" });
    expect(
      decideDaemonMergeQueue({
        ...clean,
        worktreeDirty: true,
        autoCommit: true,
        requiresPostMergeVerify: true,
        postMergeVerifyPassed: true,
      }),
    ).toEqual({ action: "AutoCommitThenMerge" });
    expect(
      decideDaemonMergeQueue({
        ...clean,
        dryRun: true,
        requiresPostMergeVerify: true,
        postMergeVerifyPassed: true,
      }),
    ).toEqual({ action: "DryRunOk" });
  });

  it("enforces factory circuit breaker precedence, disabled limits, and invalid nat rejection", () => {
    const healthy = {
      isOpen: false,
      cooldownElapsed: false,
      consecutiveFailures: 0,
      maxConsecutiveFailures: 5,
      windowSpendExceeded: false,
      windowTriggers: 0,
      maxTriggersPerWindow: 60,
    };

    expect(decideDaemonCircuitBreaker(healthy)).toEqual({ action: "Allow" });
    expect(decideDaemonCircuitBreaker({ ...healthy, consecutiveFailures: 4, windowTriggers: 59 })).toEqual({
      action: "Allow",
    });

    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        isOpen: true,
        cooldownElapsed: false,
        windowSpendExceeded: true,
        consecutiveFailures: 10,
        windowTriggers: 100,
      }),
    ).toEqual({ action: "DenyOpen" });

    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        windowSpendExceeded: true,
        consecutiveFailures: 10,
        windowTriggers: 100,
      }),
    ).toEqual({ action: "TripSpendLimit" });
    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        isOpen: true,
        cooldownElapsed: true,
        windowSpendExceeded: true,
      }),
    ).toEqual({ action: "TripSpendLimit" });

    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        consecutiveFailures: 5,
        windowTriggers: 100,
      }),
    ).toEqual({ action: "TripFailureLimit" });
    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        isOpen: true,
        cooldownElapsed: true,
        consecutiveFailures: 10,
      }),
    ).toEqual({ action: "AllowHalfOpenProbe" });
    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        consecutiveFailures: 100,
        maxConsecutiveFailures: 0,
      }),
    ).toEqual({ action: "Allow" });

    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        windowTriggers: 60,
      }),
    ).toEqual({ action: "TripRateLimit" });
    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        isOpen: true,
        cooldownElapsed: true,
        windowTriggers: 60,
      }),
    ).toEqual({ action: "TripRateLimit" });
    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        windowTriggers: 500,
        maxTriggersPerWindow: 0,
      }),
    ).toEqual({ action: "Allow" });

    expect(
      decideDaemonCircuitBreaker({
        ...healthy,
        isOpen: true,
        cooldownElapsed: true,
      }),
    ).toEqual({ action: "AllowHalfOpenProbe" });

    expect(() => decideDaemonCircuitBreaker({ ...healthy, consecutiveFailures: -1 })).toThrow(RangeError);
    expect(() => decideDaemonCircuitBreaker({ ...healthy, maxConsecutiveFailures: Number.NaN })).toThrow(RangeError);
    expect(() => decideDaemonCircuitBreaker({ ...healthy, windowTriggers: 1.5 })).toThrow(RangeError);
    expect(() => decideDaemonCircuitBreaker({ ...healthy, maxTriggersPerWindow: Number.POSITIVE_INFINITY })).toThrow(
      RangeError,
    );
  });

  it("enforces factory DAG dependency waiting, ready promotion, fail cascade, skip, cancel, and terminal finality", () => {
    const evaluatePending = (input: VerifiedFactoryDagInput): VerifiedFactoryDagDecision =>
      decideDaemonFactoryDag(input);

    // Remaining dependencies stay in WaitingDeps with Noop.
    expect(evaluatePending({ phase: "WaitingDeps", pendingDeps: 2, event: "Evaluate" })).toEqual({
      phase: "WaitingDeps",
      pendingDeps: 2,
      action: "Noop",
    });

    // DependencyCompleted decrements while > 1 remain, then promotes at 1 -> 0.
    const afterFirst = decideDaemonFactoryDag({
      phase: "WaitingDeps",
      pendingDeps: 2,
      event: "DependencyCompleted",
    });
    expect(afterFirst).toEqual({ phase: "WaitingDeps", pendingDeps: 1, action: "Noop" });

    const promoted = decideDaemonFactoryDag({
      phase: afterFirst.phase,
      pendingDeps: afterFirst.pendingDeps,
      event: "DependencyCompleted",
    });
    expect(promoted).toEqual({ phase: "Ready", pendingDeps: 0, action: "PromoteQueued" });

    // Evaluate with 0 pending deps and no blocking failure promotes to Ready.
    expect(decideDaemonFactoryDag({ phase: "WaitingDeps", pendingDeps: 0, event: "Evaluate" })).toEqual({
      phase: "Ready",
      pendingDeps: 0,
      action: "PromoteQueued",
    });

    // Fail / block policies cascade out of WaitingDeps to Blocked with CascadeFail.
    const blockedByFail = decideDaemonFactoryDag({
      phase: "WaitingDeps",
      pendingDeps: 2,
      event: "DependencyFailed",
      onFailure: "fail",
    });
    expect(blockedByFail).toEqual({ phase: "Blocked", pendingDeps: 1, action: "CascadeFail" });

    expect(
      decideDaemonFactoryDag({
        phase: "WaitingDeps",
        pendingDeps: 3,
        event: "DependencyFailed",
        onFailure: "block",
      }),
    ).toEqual({ phase: "Blocked", pendingDeps: 2, action: "CascadeFail" });

    expect(
      decideDaemonFactoryDag({
        phase: "WaitingDeps",
        pendingDeps: 1,
        event: "Evaluate",
        onFailure: "block",
        hasFailedDep: true,
      }),
    ).toEqual({ phase: "Blocked", pendingDeps: 1, action: "CascadeFail" });

    expect(
      decideDaemonFactoryDag({
        phase: "WaitingDeps",
        pendingDeps: 1,
        event: "DependencyCompleted",
        onFailure: "fail",
        hasFailedDep: true,
      }),
    ).toEqual({ phase: "Blocked", pendingDeps: 0, action: "CascadeFail" });

    // Skip policy decrements pendingDeps and promotes once remaining deps finish.
    const skippedFirst = decideDaemonFactoryDag({
      phase: "WaitingDeps",
      pendingDeps: 2,
      event: "DependencyFailed",
      onFailure: "skip",
    });
    expect(skippedFirst).toEqual({ phase: "WaitingDeps", pendingDeps: 1, action: "Noop" });

    expect(
      decideDaemonFactoryDag({
        phase: skippedFirst.phase,
        pendingDeps: skippedFirst.pendingDeps,
        event: "DependencyFailed",
        onFailure: "skip",
      }),
    ).toEqual({ phase: "Ready", pendingDeps: 0, action: "PromoteQueued" });

    expect(
      decideDaemonFactoryDag({
        phase: "WaitingDeps",
        pendingDeps: 0,
        event: "Evaluate",
        onFailure: "skip",
        hasFailedDep: true,
      }),
    ).toEqual({ phase: "Ready", pendingDeps: 0, action: "PromoteQueued" });

    // Cancel moves WaitingDeps to terminal Cancelled.
    const cancelled = decideDaemonFactoryDag({
      phase: "WaitingDeps",
      pendingDeps: 2,
      event: "Cancel",
    });
    expect(cancelled).toEqual({ phase: "Cancelled", pendingDeps: 2, action: "Cancel" });

    // Terminal states (Ready, Blocked, Cancelled) are absorbing under all DAG events.
    for (const event of ["Evaluate", "DependencyCompleted", "DependencyFailed", "Cancel"] as const) {
      expect(decideDaemonFactoryDag({ phase: "Ready", pendingDeps: 0, event })).toEqual({
        phase: "Ready",
        pendingDeps: 0,
        action: "Noop",
      });
      expect(decideDaemonFactoryDag({ phase: "Blocked", pendingDeps: 1, event })).toEqual({
        phase: "Blocked",
        pendingDeps: 1,
        action: "Noop",
      });
      expect(decideDaemonFactoryDag({ phase: "Cancelled", pendingDeps: 2, event })).toEqual({
        phase: "Cancelled",
        pendingDeps: 2,
        action: "Noop",
      });
    }

    // Invalid pendingDeps fails closed.
    expect(() =>
      decideDaemonFactoryDag({ phase: "WaitingDeps", pendingDeps: -1, event: "Evaluate" }),
    ).toThrow(RangeError);
    expect(() =>
      decideDaemonFactoryDag({ phase: "WaitingDeps", pendingDeps: Number.NaN, event: "Evaluate" }),
    ).toThrow(RangeError);
    expect(() =>
      decideDaemonFactoryDag({ phase: "WaitingDeps", pendingDeps: 1.5, event: "Evaluate" }),
    ).toThrow(RangeError);
  });

  it("enforces cascading factory retry requeue rules over the full input table", () => {
    const statuses = ["Completed", "Active", "DeadLetter", "Cancelled"] as const;
    const policies = ["fail", "block", "skip"] as const;
    let requeued = 0;
    for (const cascade of [false, true]) {
      for (const childStatus of statuses) {
        for (const pendingDeps of [0, 1, 3]) {
          for (const hasFailedDep of [false, true]) {
            for (const onFailure of policies) {
              const got = decideDaemonFactoryCascadeRetry({ cascade, childStatus, pendingDeps, hasFailedDep, onFailure });
              const retriable = childStatus === "DeadLetter" || childStatus === "Cancelled";
              const blocked = hasFailedDep && onFailure !== "skip";
              const want = !cascade || !retriable || blocked ? "Skip" : pendingDeps === 0 ? "RequeueQueued" : "RequeueWaiting";
              expect(got.action, JSON.stringify({ cascade, childStatus, pendingDeps, hasFailedDep, onFailure })).toBe(want);
              expect(got.requeue).toBe(want !== "Skip");
              if (got.requeue) requeued++;
              if (childStatus === "Completed" || childStatus === "Active") expect(got.requeue).toBe(false);
              if (blocked) expect(got.requeue).toBe(false);
            }
          }
        }
      }
    }
    expect(requeued).toBeGreaterThan(0);
    expect(decideDaemonFactoryCascadeRetry({ cascade: true, childStatus: "DeadLetter", pendingDeps: 0, hasFailedDep: false }).action).toBe(
      "RequeueQueued",
    );
    expect(() =>
      decideDaemonFactoryCascadeRetry({ cascade: true, childStatus: "DeadLetter", pendingDeps: -1, hasFailedDep: false }),
    ).toThrow(RangeError);
  });

  it("enforces merge auto-rebase pre-step: ancestor skip, conflict abort-and-park, abort failure error", () => {
    const bools = [false, true];
    for (const dryRun of bools)
      for (const autoRebase of bools)
        for (const parentTrackedDirty of bools)
          for (const targetIsAncestor of bools)
            for (const onOwnBranch of bools)
              for (const rebaseSucceeded of bools)
                for (const abortLeftMidRebase of bools) {
                  const input = { dryRun, autoRebase, parentTrackedDirty, targetIsAncestor, onOwnBranch, rebaseSucceeded, abortLeftMidRebase };
                  const got = decideDaemonMergeAutoRebase(input);
                  const eligible = !dryRun && autoRebase && !parentTrackedDirty;
                  const want = !eligible
                    ? "SkipNotEligible"
                    : targetIsAncestor
                      ? "SkipAlreadyAncestor"
                      : !onOwnBranch
                        ? "SkipNotEligible"
                        : rebaseSucceeded
                          ? "RebaseSucceeded"
                          : abortLeftMidRebase
                            ? "AbortFailedError"
                            : "RebaseAbortedParkDiverged";
                  expect(got.action, JSON.stringify(input)).toBe(want);
                  expect(got.attemptsRebase).toBe(["RebaseSucceeded", "RebaseAbortedParkDiverged", "AbortFailedError"].includes(want));
                  if (targetIsAncestor) expect(got.attemptsRebase).toBe(false);
                }
    // Optional rebase outcomes default to a failed rebase with a clean abort.
    expect(
      decideDaemonMergeAutoRebase({ dryRun: false, autoRebase: true, parentTrackedDirty: false, targetIsAncestor: false, onOwnBranch: true })
        .action,
    ).toBe("RebaseAbortedParkDiverged");
  });

  it("enforces circuit breaker statechart: cooldown denial, probe, threshold, half-open outcomes, reset", () => {
    const closed = { phase: "Closed", consecutiveFailures: 0 } as const;
    const open = { phase: "Open", consecutiveFailures: 3 } as const;
    const half = { phase: "HalfOpen", consecutiveFailures: 3 } as const;
    const healthy = { windowSpendExceeded: false, rateLimitReached: false };

    for (const state of [open, half]) {
      const denied = stepDaemonCircuitBreaker(3, state, { type: "Trigger", cooldownElapsed: false, ...healthy });
      expect(denied).toMatchObject({ action: "DenyOpen", dispatches: false, next: state });
    }
    expect(stepDaemonCircuitBreaker(3, open, { type: "Trigger", cooldownElapsed: true, ...healthy })).toMatchObject({
      action: "AllowHalfOpenProbe",
      dispatches: true,
      next: { phase: "HalfOpen" },
    });
    expect(stepDaemonCircuitBreaker(3, open, { type: "Trigger", cooldownElapsed: true, ...healthy, rateLimitReached: true }).action).toBe(
      "TripRateLimit",
    );
    expect(stepDaemonCircuitBreaker(3, closed, { type: "Trigger", cooldownElapsed: false, ...healthy })).toMatchObject({
      action: "Allow",
      dispatches: true,
      next: closed,
    });
    expect(stepDaemonCircuitBreaker(3, { phase: "Closed", consecutiveFailures: 3 }, { type: "Trigger", cooldownElapsed: false, ...healthy })).toMatchObject({
      action: "TripFailureLimit",
      dispatches: false,
      next: { phase: "Open" },
    });
    // Threshold 0 disables the consecutive-failure trip.
    expect(stepDaemonCircuitBreaker(0, { phase: "Closed", consecutiveFailures: 99 }, { type: "Failure", windowSpendExceeded: false }).next).toEqual({
      phase: "Closed",
      consecutiveFailures: 100,
    });
    // Failure outcomes count up to the threshold, then open.
    expect(stepDaemonCircuitBreaker(3, { phase: "Closed", consecutiveFailures: 1 }, { type: "Failure", windowSpendExceeded: false })).toMatchObject({
      action: "Noop",
      next: { phase: "Closed", consecutiveFailures: 2 },
    });
    expect(stepDaemonCircuitBreaker(3, { phase: "Closed", consecutiveFailures: 2 }, { type: "Failure", windowSpendExceeded: false })).toMatchObject({
      action: "TripFailureLimit",
      next: { phase: "Open", consecutiveFailures: 3 },
    });
    // Half-open probe: success closes, failure reopens.
    expect(stepDaemonCircuitBreaker(3, half, { type: "Success", windowSpendExceeded: false })).toMatchObject({
      action: "Close",
      next: { phase: "Closed", consecutiveFailures: 0 },
    });
    expect(stepDaemonCircuitBreaker(3, half, { type: "Failure", windowSpendExceeded: false })).toMatchObject({
      action: "TripFailureLimit",
      next: { phase: "Open" },
    });
    // Spend limit dominates outcomes and admissions (when not cooling down).
    expect(stepDaemonCircuitBreaker(3, half, { type: "Success", windowSpendExceeded: true })).toMatchObject({
      action: "TripSpendLimit",
      next: { phase: "Open", consecutiveFailures: 0 },
    });
    expect(stepDaemonCircuitBreaker(3, closed, { type: "Trigger", cooldownElapsed: false, windowSpendExceeded: true, rateLimitReached: false }).action).toBe(
      "TripSpendLimit",
    );
    for (const state of [closed, open, half]) {
      expect(stepDaemonCircuitBreaker(3, state, { type: "Reset" })).toMatchObject({
        action: "Close",
        next: { phase: "Closed", consecutiveFailures: 0 },
      });
    }
    expect(() => stepDaemonCircuitBreaker(-1, closed, { type: "Reset" })).toThrow(RangeError);

    // Exhaustive laws: trips always open; only Success/Reset close a non-closed breaker; Allow needs a closed breaker.
    const phases = ["Closed", "HalfOpen", "Open"] as const;
    for (const phase of phases)
      for (const consecutiveFailures of [0, 1, 2, 3])
        for (const max of [0, 3])
          for (const cooldownElapsed of [false, true])
            for (const windowSpendExceeded of [false, true])
              for (const rateLimitReached of [false, true]) {
                const state = { phase, consecutiveFailures };
                const events = [
                  { type: "Trigger", cooldownElapsed, windowSpendExceeded, rateLimitReached },
                  { type: "Success", windowSpendExceeded },
                  { type: "Failure", windowSpendExceeded },
                  { type: "Reset" },
                ] as const;
                for (const event of events) {
                  const out = stepDaemonCircuitBreaker(max, state, event);
                  if (out.action.startsWith("Trip")) expect(out.next.phase).toBe("Open");
                  if (phase !== "Closed" && out.next.phase === "Closed") expect(["Success", "Reset"]).toContain(event.type);
                  if (out.action === "Allow") expect(phase === "Closed" && out.next.phase === "Closed").toBe(true);
                  if (event.type === "Trigger" && phase !== "Closed" && !cooldownElapsed) expect(out.dispatches).toBe(false);
                }
              }
  });

  it("enforces RSS backpressure hysteresis: high engages, low releases, band holds", () => {
    const max = 1000;
    const low = defaultRssLowWatermark(max);
    expect(low).toBe(800);
    for (const active of [false, true]) {
      for (const measuredBytes of [0, 500, 800, 801, 900, 999, 1000, 1001, 5000]) {
        const got = stepDaemonRssBackpressure({ active, measuredBytes, maxBytes: max });
        const want = measuredBytes >= max ? true : measuredBytes <= low ? false : active;
        expect(got, JSON.stringify({ active, measuredBytes })).toEqual({ active: want, changed: want !== active });
      }
    }
    // No flapping: repeated in-band samples never change state, from either side.
    let state = false;
    for (const sample of [900, 950, 999, 900, 850]) {
      const out = stepDaemonRssBackpressure({ active: state, measuredBytes: sample, maxBytes: max });
      expect(out.changed).toBe(false);
      state = out.active;
    }
    state = stepDaemonRssBackpressure({ active: state, measuredBytes: 1000, maxBytes: max }).active;
    expect(state).toBe(true);
    for (const sample of [999, 900, 801]) {
      const out = stepDaemonRssBackpressure({ active: state, measuredBytes: sample, maxBytes: max });
      expect(out).toEqual({ active: true, changed: false });
    }
    expect(stepDaemonRssBackpressure({ active: true, measuredBytes: 800, maxBytes: max })).toEqual({ active: false, changed: true });
    // Disabled when maxBytes is zero, and a degenerate band falls back to a single threshold.
    expect(stepDaemonRssBackpressure({ active: true, measuredBytes: 10 ** 9, maxBytes: 0 })).toEqual({ active: false, changed: true });
    expect(stepDaemonRssBackpressure({ active: true, measuredBytes: 50, maxBytes: 100, lowBytes: 100 }).active).toBe(false);
    expect(defaultRssLowWatermark(1)).toBe(0);
    expect(() => stepDaemonRssBackpressure({ active: false, measuredBytes: -1, maxBytes: 10 })).toThrow(RangeError);
  });

  it("emits idiomatic TLA+ specs for all three daemon statecharts with gdp-wired@0.65.0 toTla", () => {
    const kernels = daemonKernels();
    const stepLawsOf = (id: string) => {
      const k = kernels.find((entry) => entry.id === id);
      return k && "stepLaws" in k ? (k.stepLaws ?? []) : [];
    };

    const approvalTla = toTla(approvalChart(), {
      module: "DaemonApprovalGate",
      enumStyle: "strings",
      guardActions: true,
      stepLaws: stepLawsOf("daemonApprovalStep"),
      stepLawMode: "auto",
    });
    expect(approvalTla.tla).toContain("MODULE DaemonApprovalGate");
    expect(approvalTla.tla).toContain('"Pending"');
    expect(approvalTla.tla).toContain('"Approved"');
    expect(approvalTla.tla).toContain('"Denied"');
    expect(approvalTla.actions).toEqual(expect.arrayContaining(["Request", "Approve", "Deny", "Expire"]));

    const idleTla = toTla(idleChart(), {
      module: "DaemonIdleLifecycle",
      params: { idleExitMs: 5 },
      enumStyle: "strings",
      guardActions: true,
      stepLaws: stepLawsOf("daemonIdleStep"),
      stepLawMode: "auto",
    });
    expect(idleTla.tla).toContain("MODULE DaemonIdleLifecycle");
    expect(idleTla.tla).toContain('"Running"');
    expect(idleTla.tla).toContain('"IdleArmed"');
    expect(idleTla.tla).toContain('"Closing"');
    expect(idleTla.tla).toContain("UNCHANGED <<");
    expect(idleTla.actions).toEqual(
      expect.arrayContaining(["ClientConnect", "ClientDisconnect", "RunStart", "RunEnd", "Tick", "Shutdown"]),
    );

    const uiPromptTla = toTla(uiPromptChart(), {
      module: "DaemonUiPromptGate",
      enumStyle: "strings",
      guardActions: true,
      stepLaws: stepLawsOf("daemonUiPromptStep"),
      stepLawMode: "auto",
    });
    expect(uiPromptTla.tla).toContain("MODULE DaemonUiPromptGate");
    expect(uiPromptTla.tla).toContain('"Pending"');
    expect(uiPromptTla.tla).toContain('"Resolved"');
    expect(uiPromptTla.tla).toContain('"Cancelled"');
    expect(uiPromptTla.actions).toEqual(
      expect.arrayContaining(["Request", "Answer", "Cancel", "ClientDisconnect", "Timeout"]),
    );
  });
});

describe("Pluggable pi-fabric/daemon embedder seams", () => {
  it("supports custom extensions, replaceCodingTools, custom providers, and custom storageFactory", async () => {
    const root = makeTempDir("pf-embed-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    let storageCalls = 0;
    const customAnchorRead = defineExtension({
      name: "embedder-anchor-read",
      tools: [
        {
          name: "read",
          description: "Anchor-aware custom read override",
          parameters: Type.Object({ path: Type.String() }),
          replay: "safe",
          async execute(args) {
            const p = String((args as { path?: string }).path ?? "");
            return { output: [{ type: "text", text: `ANCHOR[1:a1]|custom-read:${path.basename(p)}` }] };
          },
        },
      ],
    });

    const models = createModels();
    const faux = fauxProvider({
      provider: "embed",
      models: [{ id: "m1", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `const r = await tools.read({ path: "foo.ts" }); const c = await host.ping({ who: "chris" }); return { r, c };`,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx) => {
        const last = ctx.messages.at(-1);
        const content = Array.isArray(last?.content)
          ? last.content
              .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && b.type === "text")
              .map((b) => b.text)
              .join("")
          : String(last?.content ?? "");
        return fauxAssistantMessage(`embedded:${content}`);
      },
    ]);

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "embedtest01",
      maxShards: 2,
      idleExitMs: 0,
      models,
      listModels: () => [
        {
          provider: "embed",
          id: "m1",
          name: "Embed M1",
          key: "embed/m1",
          reasoning: false,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "embed", modelId: "m1" }),
      replaceCodingTools: true,
      extensions: [customAnchorRead],
      providers: {
        host: {
          description: "Custom host domain provider",
          actions: {
            ping: {
              repeatable: true,
              run: async (args) => ({ pong: args.who }),
            },
          },
        },
      },
      storageFactory: async () => {
        storageCalls++;
        return new MemoryStorage();
      },
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "embedtest01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const conv = await client!.createConversation({
      cwd: workDir,
      tools: ["read"],
      fullCodeMode: true,
    });
    await client!.submit({ conversationId: conv.id, content: "exercise embedded hooks" });
    const settled = await client!.wait(conv.id, 10_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("ANCHOR[1:a1]|custom-read:foo.ts");
    expect(settled.text).toContain('"pong": "chris"');
    expect(storageCalls).toBe(1);
  });

  it("lets embedders replace the shared daemon runner via setSharedDaemonRunnerFactory or registerAgentRunner", async () => {
    const root = makeTempDir("pf-replace-");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const capabilities = {
      recursiveFabric: true,
      steer: true,
      followUp: true,
      persistentSessions: true,
      kernels: false,
      handoff: false,
      modelDiscovery: false,
      imageInput: true,
      compaction: true,
      questions: true,
      sleep: true,
      writePolicy: true,
    } as const;

    let factoryInvocations = 0;
    const disposeFactory = setSharedDaemonRunnerFactory(() => {
      factoryInvocations++;
      return {
        kind: "hosted",
        id: "pi-durable",
        label: "Custom Embedded Shared Daemon",
        capabilities,
        prepare: (ctx) => ({ backend: "custom-embedded", id: ctx.id }),
        start: async (_loc, _ctx, reporter) => {
          reporter.finish({ status: "completed", output: "from-custom-factory" });
        },
        attach: async () => {},
        liveness: async () => "settled" as const,
        stop: async () => ({ confirmed: true }),
        close: () => {},
      };
    });
    cleanups.push(disposeFactory);

    const manager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      { runRoot: runsDir },
    );
    cleanups.push(() => manager.close());

    const res1 = await manager.run({ task: "hello factory", name: "f1", runner: "pi-durable" });
    expect(res1.status).toBe("completed");
    expect(res1.text).toBe("from-custom-factory");
    expect(factoryInvocations).toBe(1);

    // An external custom runner registered via registerAgentRunner runs cleanly beside the shared daemon!
    const externalCapabilities = {
      recursiveFabric: false,
      steer: false,
      followUp: false,
      persistentSessions: false,
      kernels: false,
      handoff: false,
      modelDiscovery: false,
      imageInput: true,
      compaction: false,
      questions: true,
      sleep: false,
      writePolicy: true,
    } as const;
    const unregister = registerAgentRunner({
      kind: "hosted",
      id: "embedder-custom",
      label: "External Embedder Runner",
      capabilities: externalCapabilities,
      prepare: (ctx) => ({ backend: "external-override", id: ctx.id }),
      start: async (_loc, _ctx, reporter) => {
        reporter.finish({ status: "completed", output: "from-external-runner" });
      },
      attach: async () => {},
      liveness: async () => "settled" as const,
      stop: async () => ({ confirmed: true }),
    });
    cleanups.push(unregister);

    const res2 = await manager.run({ task: "hello external", name: "f2", runner: "embedder-custom" });
    expect(res2.status).toBe("completed");
    expect(res2.text).toBe("from-external-runner");
  });

  it("enforces bounded Wave 7 factory healer policy across triggers, recursion, breakers, and LLM caps", () => {
    // Recursive healer jobs are always suppressed (never LLM, never recursive retry).
    expect(
      decideDaemonFactoryHealer({
        trigger: "Conflicts",
        isHealerJob: true,
        deterministicAttempts: 0,
        maxDeterministicAttempts: 3,
        llmAttempts: 0,
        maxLlmAttempts: 1,
        breakerOpen: false,
        allowLlmHeal: true,
      }),
    ).toEqual({ action: "SuppressRecursive", usesLlm: false });

    // Open breaker defers non-recursive heals without LLM calls.
    expect(
      decideDaemonFactoryHealer({
        trigger: "PostMergeVerifyFailed",
        isHealerJob: false,
        deterministicAttempts: 0,
        maxDeterministicAttempts: 3,
        llmAttempts: 0,
        maxLlmAttempts: 1,
        breakerOpen: true,
        allowLlmHeal: true,
      }),
    ).toEqual({ action: "DeferBreakerOpen", usesLlm: false });

    // DirtyParent & DeadLetterTransient retry deterministically up to cap, then escalate — NEVER invoke LLM.
    expect(
      decideDaemonFactoryHealer({
        trigger: "DirtyParent",
        isHealerJob: false,
        deterministicAttempts: 2,
        maxDeterministicAttempts: 3,
        llmAttempts: 0,
        maxLlmAttempts: 1,
        breakerOpen: false,
        allowLlmHeal: true,
      }),
    ).toEqual({ action: "RetryDeterministic", usesLlm: false });
    expect(
      decideDaemonFactoryHealer({
        trigger: "DirtyParent",
        isHealerJob: false,
        deterministicAttempts: 3,
        maxDeterministicAttempts: 3,
        llmAttempts: 0,
        maxLlmAttempts: 1,
        breakerOpen: false,
        allowLlmHeal: true,
      }),
    ).toEqual({ action: "EscalateDecision", usesLlm: false });
    expect(
      decideDaemonFactoryHealer({
        trigger: "DeadLetterTransient",
        isHealerJob: false,
        deterministicAttempts: 3,
        maxDeterministicAttempts: 3,
        llmAttempts: 0,
        maxLlmAttempts: 5,
        breakerOpen: false,
        allowLlmHeal: true,
      }),
    ).toEqual({ action: "EscalateDecision", usesLlm: false });

    // Diverged tries deterministic rebase first, then bounded LLM heal only if allowLlmHeal, else escalates.
    expect(
      decideDaemonFactoryHealer({
        trigger: "Diverged",
        isHealerJob: false,
        deterministicAttempts: 0,
        maxDeterministicAttempts: 1,
        llmAttempts: 0,
        maxLlmAttempts: 1,
        breakerOpen: false,
        allowLlmHeal: true,
      }),
    ).toEqual({ action: "RetryDeterministic", usesLlm: false });
    expect(
      decideDaemonFactoryHealer({
        trigger: "Diverged",
        isHealerJob: false,
        deterministicAttempts: 1,
        maxDeterministicAttempts: 1,
        llmAttempts: 0,
        maxLlmAttempts: 1,
        breakerOpen: false,
        allowLlmHeal: true,
      }),
    ).toEqual({ action: "EnqueueLlmHeal", usesLlm: true });

    // Conflicts / PostMergeVerifyFailed / DeadLetterCode respect allowLlmHeal & maxLlmAttempts strictly.
    for (const trigger of ["Conflicts", "PostMergeVerifyFailed", "DeadLetterCode"] as const) {
      expect(
        decideDaemonFactoryHealer({
          trigger,
          isHealerJob: false,
          deterministicAttempts: 0,
          maxDeterministicAttempts: 3,
          llmAttempts: 0,
          maxLlmAttempts: 1,
          breakerOpen: false,
          allowLlmHeal: false,
        }),
      ).toEqual({ action: "EscalateDecision", usesLlm: false });
      expect(
        decideDaemonFactoryHealer({
          trigger,
          isHealerJob: false,
          deterministicAttempts: 0,
          maxDeterministicAttempts: 3,
          llmAttempts: 0,
          maxLlmAttempts: 1,
          breakerOpen: false,
          allowLlmHeal: true,
        }),
      ).toEqual({ action: "EnqueueLlmHeal", usesLlm: true });
      expect(
        decideDaemonFactoryHealer({
          trigger,
          isHealerJob: false,
          deterministicAttempts: 0,
          maxDeterministicAttempts: 3,
          llmAttempts: 1,
          maxLlmAttempts: 1,
          breakerOpen: false,
          allowLlmHeal: true,
        }),
      ).toEqual({ action: "EscalateDecision", usesLlm: false });
    }
  });
});
