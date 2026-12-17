// Shared sharded pi-durable daemon policy kernels:
//   - daemonEligibility: Tier-1 shared daemon vs Tier-2 isolated worker routing
//   - daemonExtensionBridge: per-extension native/provider/scoped/skip/fallback classification
//   - daemonShardRouting: sharded Harness selection and maxShards bounds
//   - daemonAuthGate: local IPC handshake, protocol version, and token enforcement
//   - daemonApprovalStep: durable per-tool-call approval statechart
//   - daemonIdleStep: coordinator idle-exit and client/run lifecycle statechart
//   - daemonUiPromptStep: daemon <-> interactive TUI UI prompt lifecycle statechart
//   - daemonFactoryCascadeRetryDecision: which dependents a cascading factory retry re-queues
//   - daemonMergeAutoRebaseDecision: worktree auto-rebase pre-step before the merge queue
//   - daemonCircuitBreakerStep: Closed/HalfOpen/Open factory breaker statechart
//   - daemonRssBackpressureStep: RSS backpressure hysteresis (high/low watermark)
//   - daemonFactoryHealerDecision: self-healing dispatch & escalation budget policy
//
// Each law restates its requirement apart from the rule body. Broken variants
// must be refuted with a concrete counterexample (stuck: 'sat').
import { all, bool, chart, fun, nat, no, oneOf, when, yes } from "gdp-wired";
import type { Kernel } from "./kernel.js";

export const DAEMON_MODES = ["auto", "always", "off"] as const;
export const DAEMON_ENV_OVERRIDES = ["none", "auto", "always", "off"] as const;
export const EXTENSION_BRIDGE_DISPOSITIONS = [
  "NativeDurable",
  "BridgeProviderOnly",
  "BridgeScoped",
  "SkipUiOnly",
  "RequireIsolatedWorker",
] as const;
export const APPROVAL_PHASES = ["None", "Pending", "Approved", "Denied", "Expired"] as const;
export const APPROVAL_EVENTS = ["Request", "Approve", "Deny", "Expire"] as const;
export const APPROVAL_ACTIONS = ["Noop", "Park", "Allow", "Block"] as const;
export const IDLE_PHASES = ["Running", "IdleArmed", "Closing"] as const;
export const IDLE_EVENTS = ["ClientConnect", "ClientDisconnect", "RunStart", "RunEnd", "SetFactoryPins", "Tick", "Shutdown"] as const;
export const UI_PROMPT_PHASES = ["None", "Pending", "Resolved", "Cancelled"] as const;
export const UI_PROMPT_EVENTS = ["Request", "Answer", "Cancel", "ClientDisconnect", "Timeout"] as const;
export const UI_PROMPT_ACTIONS = ["Noop", "Dispatch", "Complete", "Abort"] as const;
export const FACTORY_JOB_PHASES = ["Queued", "Claimed", "Running", "Completed", "RetryWait", "DeadLetter", "Cancelled"] as const;
export const FACTORY_JOB_EVENTS = ["Claim", "Start", "Complete", "Fail", "RequeueDue", "Cancel", "Recover"] as const;
export const FACTORY_JOB_ACTIONS = ["Noop", "Dispatch", "RecordComplete", "ScheduleRetry", "DeadLetter", "Cancel"] as const;
export const VERIFY_GATE_PHASES = ["Idle", "Verifying", "Repairing", "Passed", "Failed"] as const;
export const VERIFY_GATE_EVENTS = ["Evaluate", "RepairDone", "Abort"] as const;
export const VERIFY_GATE_ACTIONS = ["Noop", "SettlePass", "DispatchFix", "SettleFail"] as const;
export const MERGE_QUEUE_ACTIONS = [
  "RejectMissingLease",
  "RejectWorktreeDirty",
  "AutoCommitThenMerge",
  "ParkParentDirty",
  "ParkConflicts",
  "ParkDiverged",
  "MergeReady",
  "DryRunOk",
  "ParkPostMergeVerifyFailed",
] as const;
export const CIRCUIT_BREAKER_ACTIONS = [
  "Allow",
  "DenyOpen",
  "TripFailureLimit",
  "TripSpendLimit",
  "TripRateLimit",
  "AllowHalfOpenProbe",
] as const;
export const FACTORY_DAG_PHASES = ["WaitingDeps", "Ready", "Blocked", "Cancelled"] as const;
export const FACTORY_DAG_EVENTS = ["Evaluate", "DependencyCompleted", "DependencyFailed", "Cancel"] as const;
export const FACTORY_DAG_POLICIES = ["fail", "block", "skip"] as const;
export const FACTORY_DAG_ACTIONS = ["Noop", "PromoteQueued", "CascadeFail", "Cancel"] as const;
export const CASCADE_RETRY_CHILD_STATUSES = ["Completed", "Active", "DeadLetter", "Cancelled"] as const;
export const CASCADE_RETRY_ACTIONS = ["Skip", "RequeueQueued", "RequeueWaiting"] as const;
export const MERGE_AUTO_REBASE_ACTIONS = [
  "SkipAlreadyAncestor",
  "SkipNotEligible",
  "RebaseSucceeded",
  "RebaseAbortedParkDiverged",
  "AbortFailedError",
] as const;
export const BREAKER_PHASES = ["Closed", "HalfOpen", "Open"] as const;
export const BREAKER_EVENTS = ["Trigger", "Success", "Failure", "Reset"] as const;
export const BREAKER_STEP_ACTIONS = [
  "Noop",
  "Allow",
  "DenyOpen",
  "TripFailureLimit",
  "TripSpendLimit",
  "TripRateLimit",
  "AllowHalfOpenProbe",
  "Close",
] as const;
export const FACTORY_HEALER_TRIGGERS = [
  "DirtyParent",
  "Diverged",
  "Conflicts",
  "PostMergeVerifyFailed",
  "DeadLetterTransient",
  "DeadLetterCode",
] as const;
export const FACTORY_HEALER_ACTIONS = [
  "RetryDeterministic",
  "EnqueueLlmHeal",
  "EscalateDecision",
  "DeferBreakerOpen",
  "SuppressRecursive",
] as const;

const [MODE_AUTO, MODE_ALWAYS, MODE_OFF] = [0, 1, 2];
const [ENV_NONE, ENV_AUTO, ENV_ALWAYS, ENV_OFF] = [0, 1, 2, 3];
const [EXT_NATIVE, EXT_PROVIDER_ONLY, EXT_BRIDGE_SCOPED, EXT_SKIP_UI, EXT_ISOLATED] = [0, 1, 2, 3, 4];
const [APP_NONE, APP_PENDING, APP_APPROVED, APP_DENIED, APP_EXPIRED] = [0, 1, 2, 3, 4];
const [ACT_NOOP, ACT_PARK, ACT_ALLOW, ACT_BLOCK] = [0, 1, 2, 3];
const [IDLE_RUNNING, IDLE_ARMED, IDLE_CLOSING] = [0, 1, 2];
const [UIP_NONE, UIP_PENDING, UIP_RESOLVED, UIP_CANCELLED] = [0, 1, 2, 3];
const [UIA_NOOP, UIA_DISPATCH, UIA_COMPLETE, UIA_ABORT] = [0, 1, 2, 3];
const [JOB_QUEUED, JOB_CLAIMED, JOB_RUNNING, JOB_COMPLETED, JOB_RETRY_WAIT, JOB_DEAD_LETTER, JOB_CANCELLED] = [0, 1, 2, 3, 4, 5, 6];
const [JA_NOOP, JA_DISPATCH, JA_RECORD_COMPLETE, JA_SCHEDULE_RETRY, JA_DEAD_LETTER, JA_CANCEL] = [0, 1, 2, 3, 4, 5];
const [VG_IDLE, VG_VERIFYING, VG_REPAIRING, VG_PASSED, VG_FAILED] = [0, 1, 2, 3, 4];
const [VGA_NOOP, VGA_SETTLE_PASS, VGA_DISPATCH_FIX, VGA_SETTLE_FAIL] = [0, 1, 2, 3];
const [
  MQ_REJECT_MISSING_LEASE,
  MQ_REJECT_WORKTREE_DIRTY,
  MQ_AUTO_COMMIT_THEN_MERGE,
  MQ_PARK_PARENT_DIRTY,
  MQ_PARK_CONFLICTS,
  MQ_PARK_DIVERGED,
  MQ_MERGE_READY,
  MQ_DRY_RUN_OK,
  MQ_PARK_POST_MERGE_VERIFY_FAILED,
] = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const [
  CB_ALLOW,
  CB_DENY_OPEN,
  CB_TRIP_FAILURE_LIMIT,
  CB_TRIP_SPEND_LIMIT,
  CB_TRIP_RATE_LIMIT,
  CB_ALLOW_HALF_OPEN_PROBE,
] = [0, 1, 2, 3, 4, 5];
const [DAG_WAITING_DEPS, DAG_READY, DAG_BLOCKED, DAG_CANCELLED] = [0, 1, 2, 3];
const [DA_NOOP, DA_PROMOTE_QUEUED, DA_CASCADE_FAIL, DA_CANCEL] = [0, 1, 2, 3];
const [CR_SKIP, CR_REQUEUE_QUEUED, CR_REQUEUE_WAITING] = [0, 1, 2];
const [AR_SKIP_ANCESTOR, AR_SKIP_NOT_ELIGIBLE, AR_REBASE_SUCCEEDED, AR_ABORTED_PARK_DIVERGED, AR_ABORT_FAILED_ERROR] = [0, 1, 2, 3, 4];
const [CBP_CLOSED, CBP_HALF_OPEN, CBP_OPEN] = [0, 1, 2];
const [
  CBS_NOOP,
  CBS_ALLOW,
  CBS_DENY_OPEN,
  CBS_TRIP_FAILURE_LIMIT,
  CBS_TRIP_SPEND_LIMIT,
  CBS_TRIP_RATE_LIMIT,
  CBS_ALLOW_HALF_OPEN_PROBE,
  CBS_CLOSE,
] = [0, 1, 2, 3, 4, 5, 6, 7];
const [
  FHA_RETRY_DETERMINISTIC,
  FHA_ENQUEUE_LLM_HEAL,
  FHA_ESCALATE_DECISION,
  FHA_DEFER_BREAKER_OPEN,
  FHA_SUPPRESS_RECURSIVE,
] = [0, 1, 2, 3, 4];

export type DaemonBug =
  // Eligibility
  | "always bypasses launchWrapper"
  | "external runner ignored"
  | "custom worker hijacked"
  | "off mode ignored"
  | "env override ignored"
  | "non-durable runner admitted"
  | "third-party extension ignored"
  | "legacy recovery flag ignored"
  | "autoStart false without live owner admitted"
  | "auto refuses eligible"
  | "auto refuses childSkills"
  // Extension bridge classification
  | "bridge ignores loadFailed"
  | "bridge double-loads fabric"
  | "bridge ignores durableExport"
  | "bridge allows interactive custom TUI"
  | "bridge blocks headless UI-only"
  | "bridge ignores bridgeEnabled false"
  | "bridge scopes provider-only per conversation"
  | "bridge drops fallback flag"
  // Shard routing
  | "out-of-range shard accepted"
  | "spawns past maxShards"
  | "ignores softLimit pressure"
  | "ignores explicit shard"
  | "zero maxShards accepted"
  // Auth gate
  | "unauthenticated rpc allowed"
  | "bad token accepted"
  | "protocol mismatch accepted"
  | "closing admits rpc"
  // Approval statechart
  | "writeDenied bypassed"
  | "approve reopens denied"
  | "approve reopens expired"
  | "nested call parks"
  // Idle lifecycle statechart
  | "tick closes while busy"
  | "tick ignores idleExitMs zero"
  | "tick closes before deadline"
  | "connect reopens closing"
  | "tick ignores factoryPins"
  // UI prompt lifecycle statechart
  | "ui prompt parks headless"
  | "ui prompt wrong client answers"
  | "ui prompt wrong client cancels"
  | "ui prompt disconnect hangs"
  | "ui prompt answer reopens cancelled"
  | "ui prompt timeout ignored"
  // Factory job lifecycle statechart
  | "job retry exceeds maxAttempts"
  | "job cancel reopens completed"
  | "job fail ignores deadletter"
  | "job recover skips attempt increment"
  | "job claim runs deadletter"
  // Verify gate statechart
  | "verify ignores maxFixRounds"
  | "verify skips fix increment"
  | "verify pass ignored"
  | "verify abort reopens passed"
  | "verify accepts tampered oracle"
  // Merge queue decision
  | "merge ignores dirty parent"
  | "merge ignores conflicts"
  | "merge commits without autoCommit"
  | "merge ignores failed post-merge verify"
  // Circuit breaker decision
  | "breaker allows trigger over rolling spend limit"
  | "breaker allows trigger while open before cooldown"
  | "breaker ignores consecutive failure threshold"
  | "breaker ignores rate limit"
  // Factory DAG dependency resolution statechart
  | "dag promotes while deps remain"
  | "dag failure wedges waiting"
  | "dag skip ignores pending decrement"
  | "dag cancel reopens ready"
  | "dag blocks on skip policy"
  // Factory cascade retry decision
  | "cascade retry requeues completed child"
  | "cascade retry ignores failed upstream dep"
  | "cascade retry promotes with pending deps"
  | "cascade retry ignores cascade flag"
  // Merge auto-rebase decision
  | "rebase runs when already ancestor"
  | "rebase ignores dryRun"
  | "rebase conflict reports success"
  | "rebase abort failure swallowed"
  | "rebase rewrites foreign branch"
  // Circuit breaker statechart
  | "breaker step dispatches open before cooldown"
  | "breaker step half-open success stays half-open"
  | "breaker step half-open failure stays half-open"
  | "breaker step threshold trip stays closed"
  | "breaker step reset ignores open"
  | "breaker step success closes over spend limit"
  // RSS backpressure hysteresis
  | "rss flaps inside band"
  | "rss never releases"
  | "rss ignores high watermark"
  // Factory self-healer policy
  | "healer allows recursive heal"
  | "healer ignores open breaker"
  | "healer uses llm on dirty parent"
  | "healer exceeds maxLlmAttempts"
  | "healer ignores allowLlmHeal false";

/* eslint-disable @typescript-eslint/no-explicit-any */

const expectedEffectiveMode = (configuredMode: any, envOverride: any) =>
  when(
    envOverride.is("none"),
    configuredMode,
    when(
      envOverride.is("auto"),
      configuredMode.of("auto"),
      when(envOverride.is("always"), configuredMode.of("always"), configuredMode.of("off")),
    ),
  );

const condEq = (a: any, b: any) => a.implies(b).and(b.implies(a));

export const approvalChart = (bug?: DaemonBug) => {
  const TERMINAL = ["Approved", "Denied", "Expired"] as const;
  const approveFrom =
    bug === "approve reopens denied"
      ? (["Pending", "Denied"] as const)
      : bug === "approve reopens expired"
        ? (["Pending", "Expired"] as const)
        : (["Pending"] as const);

  return chart("daemon approval gate")
    .events(...APPROVAL_EVENTS)
    .inputs({ writeDenied: bool, requiresApproval: bool, isNested: bool })
    .outputs({ action: oneOf(...APPROVAL_ACTIONS).from("Noop") })
    .states(
      {
        None: {},
        Pending: {},
        Approved: { final: true },
        Denied: { final: true },
        Expired: { final: true },
      },
      { field: "phase" },
    )
    .on("Request", {
      from: "None",
      to: "Denied",
      when: ({ writeDenied }) => (bug === "writeDenied bypassed" ? writeDenied.and(writeDenied.not()) : writeDenied),
      set: () => ({ action: "Block" as const }),
    })
    .on("Request", {
      from: "None",
      to: "Pending",
      when: ({ writeDenied, requiresApproval, isNested }) =>
        bug === "writeDenied bypassed"
          ? requiresApproval.and(isNested.not())
          : bug === "nested call parks"
            ? writeDenied.not().and(requiresApproval)
            : all(writeDenied.not(), requiresApproval, isNested.not()),
      set: () => ({ action: "Park" as const }),
    })
    .on("Request", {
      from: "None",
      to: "Approved",
      when: ({ writeDenied, requiresApproval, isNested }) =>
        bug === "writeDenied bypassed"
          ? requiresApproval.not().or(isNested)
          : bug === "nested call parks"
            ? writeDenied.not().and(requiresApproval.not())
            : writeDenied.not().and(requiresApproval.not().or(isNested)),
      set: () => ({ action: "Allow" as const }),
    })
    .on("Approve", {
      from: [...approveFrom],
      to: "Approved",
      set: () => ({ action: "Allow" as const }),
    })
    .on("Deny", {
      from: "Pending",
      to: "Denied",
      set: () => ({ action: "Block" as const }),
    })
    .on("Expire", {
      from: "Pending",
      to: "Expired",
      set: () => ({ action: "Block" as const }),
    })
    .on("Request", { from: ["Pending", ...TERMINAL], set: () => ({ action: "Noop" as const }) });
};

export const idleChart = (bug?: DaemonBug) => {
  const OPEN = ["Running", "IdleArmed"] as const;
  const connectFrom = bug === "connect reopens closing" ? ([...IDLE_PHASES] as const) : OPEN;
  const empty = ({ clients, activeRuns, factoryPins }: any) =>
    bug === "tick ignores factoryPins"
      ? clients.eq(0).and(activeRuns.eq(0))
      : clients.eq(0).and(activeRuns.eq(0)).and(factoryPins.eq(0));

  return chart("daemon idle lifecycle")
    .params({ idleExitMs: nat })
    .events(...IDLE_EVENTS)
    .inputs({ now: nat, pins: nat })
    .context({ clients: 0, activeRuns: 0, factoryPins: 0, idleSince: 0 })
    .outputs({ shouldClose: bool.from(false) })
    .states(
      {
        Running: {},
        IdleArmed: {},
        Closing: { final: true },
      },
      { field: "phase" },
    )
    .on("ClientConnect", {
      from: [...connectFrom],
      to: "Running",
      set: ({ clients }) => ({ clients: clients.plus(1), idleSince: 0, shouldClose: no }),
    })
    .on("ClientDisconnect", {
      from: [...OPEN],
      to: "Running",
      when: ({ clients }) => clients.atLeast(1),
      set: ({ clients }) => ({ clients: clients.minus(1), idleSince: 0, shouldClose: no }),
    })
    .on("RunStart", {
      from: [...OPEN],
      to: "Running",
      set: ({ activeRuns }) => ({ activeRuns: activeRuns.plus(1), idleSince: 0, shouldClose: no }),
    })
    .on("RunEnd", {
      from: [...OPEN],
      to: "Running",
      when: ({ activeRuns }) => activeRuns.atLeast(1),
      set: ({ activeRuns }) => ({ activeRuns: activeRuns.minus(1), idleSince: 0, shouldClose: no }),
    })
    .on("SetFactoryPins", {
      from: [...OPEN],
      to: "Running",
      set: ({ pins }) => ({ factoryPins: pins, idleSince: 0, shouldClose: no }),
    })
    .on("Tick", {
      from: "Running",
      to: "IdleArmed",
      when: (e) =>
        bug === "tick closes while busy"
          ? e.idleExitMs.gt(0)
          : bug === "tick ignores idleExitMs zero"
            ? empty(e)
            : empty(e).and(e.idleExitMs.gt(0)),
      set: ({ now }) => ({ idleSince: now, shouldClose: no }),
    })
    .on("Tick", {
      from: "IdleArmed",
      to: "Closing",
      when: (e) => {
        const deadlineHit =
          bug === "tick closes before deadline"
            ? e.now.atLeast(e.idleSince)
            : e.now.atLeast(e.idleSince.plus(e.idleExitMs));
        const busyOk = bug === "tick closes while busy" ? e.now.atLeast(0) : empty(e);
        const enabledOk = bug === "tick ignores idleExitMs zero" ? e.now.atLeast(0) : e.idleExitMs.gt(0);
        return all(busyOk, enabledOk, deadlineHit);
      },
      set: () => ({ shouldClose: yes }),
    })
    .on("Tick", {
      from: "IdleArmed",
      to: "Running",
      when: (e) => empty(e).not().or(e.idleExitMs.eq(0)),
      set: () => ({ idleSince: 0, shouldClose: no }),
    })
    .on("Shutdown", {
      from: [...OPEN],
      to: "Closing",
      set: () => ({ shouldClose: yes }),
    });
};

export const factoryJobChart = (bug?: DaemonBug) => {
  const INFLIGHT = ["Claimed", "Running"] as const;
  const ACTIVE = ["Queued", "Claimed", "Running", "RetryWait"] as const;
  const claimFrom = bug === "job claim runs deadletter" ? ["Queued", "DeadLetter"] : "Queued";
  const cancelFrom = bug === "job cancel reopens completed" ? ([...ACTIVE, "Completed"] as const) : ([...ACTIVE] as const);

  return chart("daemon factory job lifecycle")
    .params({ maxAttempts: nat })
    .events(...FACTORY_JOB_EVENTS)
    .context({ attempts: 0 })
    .outputs({ action: oneOf(...FACTORY_JOB_ACTIONS).from("Noop") })
    .states(
      {
        Queued: {},
        Claimed: {},
        Running: {},
        Completed: bug === "job cancel reopens completed" ? {} : { final: true },
        RetryWait: {},
        DeadLetter: bug === "job claim runs deadletter" ? {} : { final: true },
        Cancelled: { final: true },
      },
      { field: "phase" },
    )
    .on("Claim", {
      from: claimFrom,
      to: "Claimed",
      when: ({ attempts, maxAttempts }) =>
        bug === "job claim runs deadletter"
          ? attempts.atLeast(0)
          : bug === "job retry exceeds maxAttempts"
            ? attempts.atMost(maxAttempts)
            : attempts.lt(maxAttempts),
      set: () => ({ action: "Noop" as const }),
    })
    .on("Start", {
      from: "Claimed",
      to: "Running",
      set: () => ({ action: "Dispatch" as const }),
    })
    .on("Complete", {
      from: "Running",
      to: "Completed",
      set: () => ({ action: "RecordComplete" as const }),
    })
    .on("Fail", {
      from: [...INFLIGHT],
      to: "RetryWait",
      when: ({ attempts, maxAttempts }) =>
        bug === "job fail ignores deadletter"
          ? attempts.atLeast(0)
          : bug === "job retry exceeds maxAttempts"
            ? attempts.lt(maxAttempts)
            : attempts.plus(1).lt(maxAttempts),
      set: ({ attempts }) => ({ attempts: attempts.plus(1), action: "ScheduleRetry" as const }),
    })
    .on("Fail", {
      from: [...INFLIGHT],
      to: "DeadLetter",
      when: ({ attempts, maxAttempts }) =>
        bug === "job fail ignores deadletter"
          ? attempts.lt(0)
          : bug === "job retry exceeds maxAttempts"
            ? attempts.atLeast(maxAttempts)
            : attempts.plus(1).atLeast(maxAttempts),
      set: ({ attempts }) => ({ attempts: attempts.plus(1), action: "DeadLetter" as const }),
    })
    .on("RequeueDue", {
      from: "RetryWait",
      to: "Queued",
      set: () => ({ action: "Noop" as const }),
    })
    .on("Cancel", {
      from: [...cancelFrom],
      to: "Cancelled",
      set: () => ({ action: "Cancel" as const }),
    })
    .on("Recover", {
      from: [...INFLIGHT],
      to: "RetryWait",
      when: ({ attempts, maxAttempts }) => attempts.plus(1).lt(maxAttempts),
      set: ({ attempts }) => ({
        attempts: bug === "job recover skips attempt increment" ? attempts : attempts.plus(1),
        action: "ScheduleRetry" as const,
      }),
    })
    .on("Recover", {
      from: [...INFLIGHT],
      to: "DeadLetter",
      when: ({ attempts, maxAttempts }) => attempts.plus(1).atLeast(maxAttempts),
      set: ({ attempts }) => ({
        attempts: bug === "job recover skips attempt increment" ? attempts : attempts.plus(1),
        action: "DeadLetter" as const,
      }),
    });
};

export const uiPromptChart = (bug?: DaemonBug) => {
  const answerFrom =
    bug === "ui prompt answer reopens cancelled"
      ? (["Pending", "Cancelled"] as const)
      : (["Pending"] as const);

  return chart("daemon ui prompt gate")
    .events(...UI_PROMPT_EVENTS)
    .inputs({ hasInteractiveClient: bool, clientMatches: bool })
    .outputs({ action: oneOf(...UI_PROMPT_ACTIONS).from("Noop") })
    .states(
      {
        None: {},
        Pending: {},
        Resolved: { final: true },
        Cancelled: { final: true },
      },
      { field: "phase" },
    )
    .on("Request", {
      from: "None",
      to: "Pending",
      when: ({ hasInteractiveClient }) =>
        bug === "ui prompt parks headless"
          ? hasInteractiveClient.or(hasInteractiveClient.not())
          : hasInteractiveClient,
      set: () => ({ action: "Dispatch" as const }),
    })
    .on("Request", {
      from: "None",
      to: "Cancelled",
      when: ({ hasInteractiveClient }) =>
        bug === "ui prompt parks headless"
          ? hasInteractiveClient.and(hasInteractiveClient.not())
          : hasInteractiveClient.not(),
      set: () => ({ action: "Abort" as const }),
    })
    .on("Answer", {
      from: [...answerFrom],
      to: "Resolved",
      when: ({ clientMatches }) =>
        bug === "ui prompt wrong client answers"
          ? clientMatches.or(clientMatches.not())
          : clientMatches,
      set: () => ({ action: "Complete" as const }),
    })
    .on("Cancel", {
      from: "Pending",
      to: "Cancelled",
      when: ({ clientMatches }) =>
        bug === "ui prompt wrong client cancels"
          ? clientMatches.or(clientMatches.not())
          : clientMatches,
      set: () => ({ action: "Abort" as const }),
    })
    .on("ClientDisconnect", {
      from: "Pending",
      to: "Cancelled",
      when: ({ clientMatches }) =>
        bug === "ui prompt disconnect hangs"
          ? clientMatches.and(clientMatches.not())
          : clientMatches,
      set: () => ({ action: "Abort" as const }),
    })
    .on("Timeout", {
      from: "Pending",
      to: "Cancelled",
      when: ({ clientMatches }) =>
        bug === "ui prompt timeout ignored"
          ? clientMatches.and(clientMatches.not())
          : clientMatches.or(clientMatches.not()),
      set: () => ({ action: "Abort" as const }),
    })
    .on("Request", {
      from: ["Pending", "Resolved", "Cancelled"],
      set: () => ({ action: "Noop" as const }),
    });
};

export const verifyGateChart = (bug?: DaemonBug) => {
  const abortFrom =
    bug === "verify abort reopens passed"
      ? (["Idle", "Verifying", "Repairing", "Passed"] as const)
      : (["Idle", "Verifying", "Repairing"] as const);
  const effectivelyPassed = (passed: any, oracleTampered: any) =>
    bug === "verify accepts tampered oracle" ? passed : passed.and(oracleTampered.not());

  return chart("daemon verify gate")
    .params({ maxFixRounds: nat })
    .events(...VERIFY_GATE_EVENTS)
    .inputs({ passed: bool, hasVerify: bool, oracleTampered: bool })
    .context({ fixRounds: 0 })
    .outputs({ action: oneOf(...VERIFY_GATE_ACTIONS).from("Noop") })
    .states(
      {
        Idle: {},
        Verifying: {},
        Repairing: {},
        Passed: bug === "verify abort reopens passed" ? {} : { final: true },
        Failed: { final: true },
      },
      { field: "phase" },
    )
    .on("Evaluate", {
      from: "Idle",
      to: "Passed",
      when: ({ hasVerify }) => hasVerify.not(),
      set: () => ({ action: "SettlePass" as const }),
    })
    .on("Evaluate", {
      from: "Idle",
      to: "Verifying",
      when: ({ hasVerify }) => hasVerify,
      set: () => ({ action: "Noop" as const }),
    })
    .on("Evaluate", {
      from: "Verifying",
      to: "Passed",
      when: ({ passed, oracleTampered }) =>
        bug === "verify pass ignored" ? passed.and(passed.not()) : effectivelyPassed(passed, oracleTampered),
      set: () => ({ action: "SettlePass" as const }),
    })
    .on("Evaluate", {
      from: "Verifying",
      to: "Repairing",
      when: ({ passed, oracleTampered, fixRounds, maxFixRounds }) =>
        bug === "verify pass ignored"
          ? fixRounds.lt(maxFixRounds)
          : bug === "verify ignores maxFixRounds"
            ? effectivelyPassed(passed, oracleTampered).not().and(fixRounds.atMost(maxFixRounds))
            : effectivelyPassed(passed, oracleTampered).not().and(fixRounds.lt(maxFixRounds)),
      set: ({ fixRounds }) => ({
        fixRounds: bug === "verify skips fix increment" ? fixRounds : fixRounds.plus(1),
        action: "DispatchFix" as const,
      }),
    })
    .on("Evaluate", {
      from: "Verifying",
      to: "Failed",
      when: ({ passed, oracleTampered, fixRounds, maxFixRounds }) =>
        bug === "verify pass ignored"
          ? fixRounds.atLeast(maxFixRounds)
          : bug === "verify ignores maxFixRounds"
            ? effectivelyPassed(passed, oracleTampered).not().and(fixRounds.gt(maxFixRounds))
            : effectivelyPassed(passed, oracleTampered).not().and(fixRounds.atLeast(maxFixRounds)),
      set: () => ({ action: "SettleFail" as const }),
    })
    .on("RepairDone", {
      from: "Repairing",
      to: "Verifying",
      set: () => ({ action: "Noop" as const }),
    })
    .on("Abort", {
      from: [...abortFrom],
      to: "Failed",
      set: () => ({ action: "SettleFail" as const }),
    });
};

export const factoryDagChart = (bug?: DaemonBug) => {
  const cancelFrom =
    bug === "dag cancel reopens ready"
      ? (["WaitingDeps", "Ready"] as const)
      : (["WaitingDeps"] as const);
  const blockedByFailure = (hasFailedDep: any, onFailure: any) =>
    hasFailedDep.and(onFailure.is("skip").not());

  return chart("daemon factory dag dependency resolution")
    .events(...FACTORY_DAG_EVENTS)
    .inputs({ onFailure: oneOf(...FACTORY_DAG_POLICIES), hasFailedDep: bool })
    .context({ pendingDeps: 0 })
    .outputs({ action: oneOf(...FACTORY_DAG_ACTIONS).from("Noop") })
    .states(
      {
        WaitingDeps: {},
        Ready: bug === "dag cancel reopens ready" ? {} : { final: true },
        Blocked: { final: true },
        Cancelled: { final: true },
      },
      { field: "phase" },
    )
    .on("Evaluate", {
      from: "WaitingDeps",
      to: "Blocked",
      when: ({ hasFailedDep, onFailure }) => blockedByFailure(hasFailedDep, onFailure),
      set: ({ pendingDeps }) => ({ pendingDeps, action: "CascadeFail" as const }),
    })
    .on("Evaluate", {
      from: "WaitingDeps",
      to: "Ready",
      when: ({ hasFailedDep, onFailure, pendingDeps }) =>
        bug === "dag promotes while deps remain"
          ? blockedByFailure(hasFailedDep, onFailure).not()
          : blockedByFailure(hasFailedDep, onFailure).not().and(pendingDeps.eq(0)),
      set: () => ({ pendingDeps: 0, action: "PromoteQueued" as const }),
    })
    .on("Evaluate", {
      from: "WaitingDeps",
      to: "WaitingDeps",
      when: ({ hasFailedDep, onFailure, pendingDeps }) =>
        bug === "dag promotes while deps remain"
          ? hasFailedDep.and(hasFailedDep.not())
          : blockedByFailure(hasFailedDep, onFailure).not().and(pendingDeps.gt(0)),
      set: ({ pendingDeps }) => ({ pendingDeps, action: "Noop" as const }),
    })
    .on("DependencyCompleted", {
      from: "WaitingDeps",
      to: "Blocked",
      when: ({ hasFailedDep, onFailure }) => blockedByFailure(hasFailedDep, onFailure),
      set: ({ pendingDeps }) => ({
        pendingDeps: when(pendingDeps.gt(0), pendingDeps.minus(1), 0),
        action: "CascadeFail" as const,
      }),
    })
    .on("DependencyCompleted", {
      from: "WaitingDeps",
      to: "WaitingDeps",
      when: ({ hasFailedDep, onFailure, pendingDeps }) =>
        blockedByFailure(hasFailedDep, onFailure).not().and(pendingDeps.gt(1)),
      set: ({ pendingDeps }) => ({ pendingDeps: pendingDeps.minus(1), action: "Noop" as const }),
    })
    .on("DependencyCompleted", {
      from: "WaitingDeps",
      to: "Ready",
      when: ({ hasFailedDep, onFailure, pendingDeps }) =>
        blockedByFailure(hasFailedDep, onFailure).not().and(pendingDeps.atMost(1)),
      set: () => ({ pendingDeps: 0, action: "PromoteQueued" as const }),
    })
    .on("DependencyFailed", {
      from: "WaitingDeps",
      to: bug === "dag failure wedges waiting" ? "WaitingDeps" : "Blocked",
      when: ({ onFailure }) =>
        bug === "dag blocks on skip policy" ? onFailure.is("skip").or(onFailure.is("skip").not()) : onFailure.is("skip").not(),
      set: ({ pendingDeps }) => ({
        pendingDeps: when(pendingDeps.gt(0), pendingDeps.minus(1), 0),
        action: bug === "dag failure wedges waiting" ? ("Noop" as const) : ("CascadeFail" as const),
      }),
    })
    .on("DependencyFailed", {
      from: "WaitingDeps",
      to: "WaitingDeps",
      when: ({ onFailure, pendingDeps }) =>
        bug === "dag blocks on skip policy"
          ? onFailure.is("skip").and(onFailure.is("skip").not())
          : bug === "dag skip ignores pending decrement"
            ? onFailure.is("skip")
            : onFailure.is("skip").and(pendingDeps.gt(1)),
      set: ({ pendingDeps }) => ({
        pendingDeps: bug === "dag skip ignores pending decrement" ? pendingDeps : pendingDeps.minus(1),
        action: "Noop" as const,
      }),
    })
    .on("DependencyFailed", {
      from: "WaitingDeps",
      to: "Ready",
      when: ({ onFailure, pendingDeps }) =>
        bug === "dag blocks on skip policy" || bug === "dag skip ignores pending decrement"
          ? onFailure.is("skip").and(onFailure.is("skip").not())
          : onFailure.is("skip").and(pendingDeps.atMost(1)),
      set: () => ({ pendingDeps: 0, action: "PromoteQueued" as const }),
    })
    .on("Cancel", {
      from: [...cancelFrom],
      to: "Cancelled",
      set: ({ pendingDeps }) => ({ pendingDeps, action: "Cancel" as const }),
    });
};

export const circuitBreakerChart = (bug?: DaemonBug) => {
  const failureTrip = ({ maxConsecutiveFailures, consecutiveFailures }: any) =>
    maxConsecutiveFailures.gt(0).and(consecutiveFailures.atLeast(maxConsecutiveFailures));
  const failureOutcomeTrip = ({ maxConsecutiveFailures, consecutiveFailures }: any) =>
    maxConsecutiveFailures.gt(0).and(consecutiveFailures.plus(1).atLeast(maxConsecutiveFailures));
  const resetFrom = bug === "breaker step reset ignores open" ? (["Closed", "HalfOpen"] as const) : (["Closed", "HalfOpen", "Open"] as const);

  const c = chart("daemon circuit breaker lifecycle")
    .params({ maxConsecutiveFailures: nat })
    .events(...BREAKER_EVENTS)
    .inputs({ cooldownElapsed: bool, spendExceeded: bool, rateExceeded: bool })
    .context({ consecutiveFailures: 0 })
    .outputs({ action: oneOf(...BREAKER_STEP_ACTIONS).from("Noop") })
    .states({ Closed: {}, HalfOpen: {}, Open: {} }, { field: "phase" });

  return (
    c
      // Trigger admission while open or half-open: deny before cooldown.
      .on("Trigger", {
        from: "Open",
        to: "Open",
        when: ({ cooldownElapsed }) => cooldownElapsed.not(),
        set: () => ({
          action: bug === "breaker step dispatches open before cooldown" ? ("AllowHalfOpenProbe" as const) : ("DenyOpen" as const),
        }),
      })
      .on("Trigger", {
        from: "HalfOpen",
        to: "HalfOpen",
        when: ({ cooldownElapsed }) => cooldownElapsed.not(),
        set: () => ({
          action: bug === "breaker step dispatches open before cooldown" ? ("AllowHalfOpenProbe" as const) : ("DenyOpen" as const),
        }),
      })
      .on("Trigger", {
        from: ["Open", "HalfOpen"],
        to: "Open",
        when: ({ cooldownElapsed, spendExceeded }) => cooldownElapsed.and(spendExceeded),
        set: () => ({ action: "TripSpendLimit" as const }),
      })
      .on("Trigger", {
        from: ["Open", "HalfOpen"],
        to: "Open",
        when: ({ cooldownElapsed, spendExceeded, rateExceeded }) => all(cooldownElapsed, spendExceeded.not(), rateExceeded),
        set: () => ({ action: "TripRateLimit" as const }),
      })
      .on("Trigger", {
        from: ["Open", "HalfOpen"],
        to: "HalfOpen",
        when: ({ cooldownElapsed, spendExceeded, rateExceeded }) => all(cooldownElapsed, spendExceeded.not(), rateExceeded.not()),
        set: () => ({ action: "AllowHalfOpenProbe" as const }),
      })
      // Trigger admission while closed.
      .on("Trigger", {
        from: "Closed",
        to: "Open",
        when: ({ spendExceeded }) => spendExceeded,
        set: () => ({ action: "TripSpendLimit" as const }),
      })
      .on("Trigger", {
        from: "Closed",
        to: bug === "breaker step threshold trip stays closed" ? "Closed" : "Open",
        when: (v: any) => v.spendExceeded.not().and(failureTrip(v)),
        set: () => ({ action: "TripFailureLimit" as const }),
      })
      .on("Trigger", {
        from: "Closed",
        to: "Open",
        when: (v: any) => all(v.spendExceeded.not(), failureTrip(v).not(), v.rateExceeded),
        set: () => ({ action: "TripRateLimit" as const }),
      })
      .on("Trigger", {
        from: "Closed",
        to: "Closed",
        when: (v: any) => all(v.spendExceeded.not(), failureTrip(v).not(), v.rateExceeded.not()),
        set: () => ({ action: "Allow" as const }),
      })
      // Completed outcome: spend limit trips, otherwise the breaker closes and failures reset.
      .on("Success", {
        from: ["Closed", "HalfOpen", "Open"],
        to: "Open",
        when: ({ spendExceeded }) => (bug === "breaker step success closes over spend limit" ? spendExceeded.and(spendExceeded.not()) : spendExceeded),
        set: () => ({ consecutiveFailures: 0, action: "TripSpendLimit" as const }),
      })
      .on("Success", {
        from: ["Closed", "Open"],
        to: "Closed",
        when: ({ spendExceeded }) => (bug === "breaker step success closes over spend limit" ? spendExceeded.or(spendExceeded.not()) : spendExceeded.not()),
        set: () => ({ consecutiveFailures: 0, action: "Close" as const }),
      })
      .on("Success", {
        from: "HalfOpen",
        to: bug === "breaker step half-open success stays half-open" ? "HalfOpen" : "Closed",
        when: ({ spendExceeded }) => (bug === "breaker step success closes over spend limit" ? spendExceeded.or(spendExceeded.not()) : spendExceeded.not()),
        set: () => ({ consecutiveFailures: 0, action: "Close" as const }),
      })
      // Failed outcome: spend limit and failed half-open probe reopen, then the consecutive failure threshold.
      .on("Failure", {
        from: ["Closed", "HalfOpen", "Open"],
        to: "Open",
        when: ({ spendExceeded }) => spendExceeded,
        set: ({ consecutiveFailures }) => ({ consecutiveFailures: consecutiveFailures.plus(1), action: "TripSpendLimit" as const }),
      })
      .on("Failure", {
        from: "HalfOpen",
        to: bug === "breaker step half-open failure stays half-open" ? "HalfOpen" : "Open",
        when: ({ spendExceeded }) => spendExceeded.not(),
        set: ({ consecutiveFailures }) => ({ consecutiveFailures: consecutiveFailures.plus(1), action: "TripFailureLimit" as const }),
      })
      .on("Failure", {
        from: ["Closed", "Open"],
        to: "Open",
        when: (v: any) => v.spendExceeded.not().and(failureOutcomeTrip(v)),
        set: ({ consecutiveFailures }) => ({ consecutiveFailures: consecutiveFailures.plus(1), action: "TripFailureLimit" as const }),
      })
      .on("Failure", {
        from: "Closed",
        to: "Closed",
        when: (v: any) => v.spendExceeded.not().and(failureOutcomeTrip(v).not()),
        set: ({ consecutiveFailures }) => ({ consecutiveFailures: consecutiveFailures.plus(1), action: "Noop" as const }),
      })
      .on("Failure", {
        from: "Open",
        to: "Open",
        when: (v: any) => v.spendExceeded.not().and(failureOutcomeTrip(v).not()),
        set: ({ consecutiveFailures }) => ({ consecutiveFailures: consecutiveFailures.plus(1), action: "Noop" as const }),
      })
      // Operator reset closes from every phase.
      .on("Reset", {
        from: [...resetFrom],
        to: "Closed",
        set: () => ({ consecutiveFailures: 0, action: "Close" as const }),
      })
  );
};

export const daemonKernels = (bug?: DaemonBug): Kernel[] => {
  // 1. Tier-1 vs Tier-2 routing eligibility decision.
  const eligibility = fun("shared daemon eligibility")
    .inputs({
      configuredMode: oneOf(...DAEMON_MODES),
      envOverride: oneOf(...DAEMON_ENV_OVERRIDES),
      runnerIsDurable: bool,
      transportEligible: bool,
      hasLaunchWrapper: bool,
      hasCustomWorkerPath: bool,
      hasExternalRunner: bool,
      durableWorkerRecovery: bool,
      durableWorkerSession: bool,
      hasChildSkills: bool,
      hasSessionPins: bool,
      extensionsEnabled: bool,
      hasThirdPartyExtensions: bool,
      autoStart: bool,
      liveOwnerPresent: bool,
    })
    .returns((e) => {
      const effectiveMode =
        bug === "env override ignored"
          ? e.configuredMode
          : when(
              e.envOverride.is("none"),
              e.configuredMode,
              when(
                e.envOverride.is("auto"),
                e.configuredMode.of("auto"),
                when(e.envOverride.is("always"), e.configuredMode.of("always"), e.configuredMode.of("off")),
              ),
            );
      const hardGuards = all(
        bug === "non-durable runner admitted" ? e.transportEligible : e.runnerIsDurable,
        e.transportEligible,
        bug === "always bypasses launchWrapper" ? e.transportEligible : e.hasLaunchWrapper.not(),
        bug === "custom worker hijacked" ? e.transportEligible : e.hasCustomWorkerPath.not(),
        bug === "external runner ignored" ? e.transportEligible : e.hasExternalRunner.not(),
      );
      const autoGuards = all(
        bug === "legacy recovery flag ignored" ? e.transportEligible : e.durableWorkerRecovery.not(),
        e.durableWorkerSession.not(),
        bug === "auto refuses childSkills" ? e.hasChildSkills.not() : e.transportEligible,
        e.hasSessionPins.not(),
        bug === "third-party extension ignored"
          ? e.transportEligible
          : e.extensionsEnabled.and(e.hasThirdPartyExtensions).not(),
        bug === "autoStart false without live owner admitted"
          ? e.transportEligible
          : e.autoStart.or(e.liveOwnerPresent),
      );
      const useSharedDaemon =
        bug === "off mode ignored"
          ? hardGuards.and(effectiveMode.eq(MODE_ALWAYS).or(autoGuards))
          : bug === "auto refuses eligible"
            ? hardGuards.and(effectiveMode.eq(MODE_ALWAYS))
            : hardGuards.and(
                effectiveMode.eq(MODE_ALWAYS).or(effectiveMode.eq(MODE_AUTO).and(autoGuards)),
              );
      return { effectiveMode, useSharedDaemon };
    });

  // 2. Shard selection and bounds enforcement.
  const shardRouting = fun("daemon shard routing")
    .inputs({
      maxShards: nat,
      openShards: nat,
      softLimit: nat,
      requestedValid: bool,
      requestedShard: nat,
      leastLoadedShard: nat,
      leastLoadedCount: nat,
    })
    .returns((e) => {
      const configValid =
        bug === "zero maxShards accepted"
          ? all(e.maxShards.atLeast(0), e.openShards.atMost(e.maxShards), e.leastLoadedShard.atMost(e.openShards))
          : all(
              e.maxShards.gt(0),
              e.openShards.gt(0),
              e.openShards.atMost(e.maxShards),
              e.leastLoadedShard.lt(e.openShards),
            );
      const requestFits =
        bug === "out-of-range shard accepted"
          ? e.requestedValid.or(e.requestedValid.not())
          : e.requestedValid.not().or(e.requestedShard.lt(e.maxShards));
      const valid = configValid.and(requestFits);
      const shouldSpawnNew =
        bug === "spawns past maxShards"
          ? e.softLimit.gt(0).and(e.leastLoadedCount.atLeast(e.softLimit))
          : bug === "ignores softLimit pressure"
            ? e.maxShards.lt(0)
            : all(e.softLimit.gt(0), e.leastLoadedCount.atLeast(e.softLimit), e.openShards.lt(e.maxShards));
      const selectedShard = when(
        valid.not(),
        0,
        when(
          bug === "ignores explicit shard" ? e.maxShards.lt(0) : e.requestedValid,
          e.requestedShard,
          when(shouldSpawnNew, e.openShards, e.leastLoadedShard),
        ),
      );
      const openNewShard = valid.and(
        when(
          bug === "ignores explicit shard" ? e.maxShards.lt(0) : e.requestedValid,
          e.requestedShard.atLeast(e.openShards),
          shouldSpawnNew,
        ),
      );
      return { valid, selectedShard, openNewShard };
    });

  // 3. Handshake & authentication gate.
  const authGate = fun("daemon ipc auth gate")
    .inputs({
      authenticated: bool,
      isHello: bool,
      protocolMatches: bool,
      tokenMatches: bool,
      closing: bool,
    })
    .returns((e) => {
      const helloOk = all(
        bug === "protocol mismatch accepted" ? e.isHello : e.protocolMatches,
        bug === "bad token accepted" ? e.isHello : e.tokenMatches,
      );
      const notClosing = bug === "closing admits rpc" ? e.isHello.or(e.isHello.not()) : e.closing.not();
      const allowed = notClosing.and(
        when(
          e.isHello,
          helloOk,
          bug === "unauthenticated rpc allowed" ? e.isHello.not() : e.authenticated,
        ),
      );
      const nextAuthenticated = notClosing.and(
        when(e.isHello, helloOk, e.authenticated),
      );
      const closeConnection = e.closing.or(e.isHello.and(helloOk.not()));
      return { allowed, nextAuthenticated, closeConnection };
    });

  // 4. Durable tool approval statechart.
  const appChart = approvalChart(bug);
  const appRule = appChart.rule;
  const onApp = (name: (typeof APPROVAL_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 5. Coordinator idle-exit lifecycle statechart.
  const idleC = idleChart(bug);
  const idleRule = idleC.rule;
  const onIdle = (name: (typeof IDLE_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 7. Daemon <-> interactive TUI UI prompt lifecycle statechart.
  const uiPromptC = uiPromptChart(bug);
  const uiPromptRule = uiPromptC.rule;
  const onUiPrompt = (name: (typeof UI_PROMPT_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 8. Durable daemon factory job lifecycle statechart.
  const factoryJobC = factoryJobChart(bug);
  const factoryJobRule = factoryJobC.rule;
  const onJob = (name: (typeof FACTORY_JOB_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 9. Bounded coding verify-and-fix gate statechart.
  const verifyGateC = verifyGateChart(bug);
  const verifyGateRule = verifyGateC.rule;
  const onVerify = (name: (typeof VERIFY_GATE_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 12. Factory job dependency DAG resolution statechart.
  const factoryDagC = factoryDagChart(bug);
  const factoryDagRule = factoryDagC.rule;
  const onDag = (name: (typeof FACTORY_DAG_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 10. Worktree merge queue safety decision.
  const mergeQueue = fun("daemon merge queue")
    .inputs({
      hasLease: bool,
      worktreeDirty: bool,
      autoCommit: bool,
      parentTrackedDirty: bool,
      dryRun: bool,
      hasConflicts: bool,
      ffOnlyDiverged: bool,
      requiresPostMergeVerify: bool,
      postMergeVerifyPassed: bool,
    })
    .returns((e) => {
      const rejectDirty =
        bug === "merge commits without autoCommit"
          ? e.hasLease.and(e.hasLease.not())
          : e.worktreeDirty.and(e.autoCommit.not());
      const parkConflicts =
        bug === "merge ignores conflicts"
          ? e.hasLease.and(e.hasLease.not())
          : e.hasConflicts;
      const parkPostMergeVerifyFailed =
        bug === "merge ignores failed post-merge verify"
          ? e.hasLease.and(e.hasLease.not())
          : e.requiresPostMergeVerify.and(e.postMergeVerifyPassed.not());
      const parkParentDirty =
        bug === "merge ignores dirty parent"
          ? e.hasLease.and(e.hasLease.not())
          : e.parentTrackedDirty;

      const action = when(
        e.hasLease.not(),
        MQ_REJECT_MISSING_LEASE,
        when(
          rejectDirty,
          MQ_REJECT_WORKTREE_DIRTY,
          when(
            e.ffOnlyDiverged,
            MQ_PARK_DIVERGED,
            when(
              parkConflicts,
              MQ_PARK_CONFLICTS,
              when(
                parkPostMergeVerifyFailed,
                MQ_PARK_POST_MERGE_VERIFY_FAILED,
                when(
                  e.dryRun,
                  MQ_DRY_RUN_OK,
                  when(
                    parkParentDirty,
                    MQ_PARK_PARENT_DIRTY,
                    when(
                      e.worktreeDirty.and(e.autoCommit),
                      MQ_AUTO_COMMIT_THEN_MERGE,
                      MQ_MERGE_READY,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      return { action };
    });

  // 11. Daemon factory circuit breaker admission decision.
  const circuitBreaker = fun("daemon circuit breaker")
    .inputs({
      isOpen: bool,
      cooldownElapsed: bool,
      consecutiveFailures: nat,
      maxConsecutiveFailures: nat,
      windowSpendExceeded: bool,
      windowTriggers: nat,
      maxTriggersPerWindow: nat,
    })
    .returns((e) => {
      const denyOpen =
        bug === "breaker allows trigger while open before cooldown"
          ? e.isOpen.and(e.isOpen.not())
          : e.isOpen.and(e.cooldownElapsed.not());
      const tripSpend =
        bug === "breaker allows trigger over rolling spend limit"
          ? e.windowSpendExceeded.and(e.windowSpendExceeded.not())
          : e.windowSpendExceeded;
      const tripFailure =
        bug === "breaker ignores consecutive failure threshold"
          ? e.isOpen.and(e.isOpen.not())
          : all(
              e.isOpen.not(),
              e.maxConsecutiveFailures.gt(0),
              e.consecutiveFailures.atLeast(e.maxConsecutiveFailures),
            );
      const tripRate =
        bug === "breaker ignores rate limit"
          ? e.isOpen.and(e.isOpen.not())
          : all(
              e.maxTriggersPerWindow.gt(0),
              e.windowTriggers.atLeast(e.maxTriggersPerWindow),
            );

      const action = when(
        denyOpen,
        CB_DENY_OPEN,
        when(
          tripSpend,
          CB_TRIP_SPEND_LIMIT,
          when(
            tripFailure,
            CB_TRIP_FAILURE_LIMIT,
            when(
              tripRate,
              CB_TRIP_RATE_LIMIT,
              when(
                e.isOpen.and(e.cooldownElapsed),
                CB_ALLOW_HALF_OPEN_PROBE,
                CB_ALLOW,
              ),
            ),
          ),
        ),
      );
      return { action };
    });

  // 6. Per-extension bridge classification (native durable, provider-only shared, scoped bridge, skip UI-only, or isolated fallback).
  const extensionBridge = fun("daemon extension bridge")
    .inputs({
      isFabric: bool,
      hasDurableExport: bool,
      loadFailed: bool,
      bridgeEnabled: bool,
      isInteractive: bool,
      registersProvider: bool,
      hasRuntimeHooks: bool,
      hasCustomTools: bool,
      hasCustomTuiRenderer: bool,
    })
    .returns((e) => {
      const fabricNative = bug === "bridge double-loads fabric" ? e.isFabric.and(e.isFabric.not()) : e.isFabric;
      const failed = bug === "bridge ignores loadFailed" ? e.loadFailed.and(e.loadFailed.not()) : e.loadFailed;
      const durableNative =
        bug === "bridge ignores durableExport" ? e.hasDurableExport.and(e.hasDurableExport.not()) : e.hasDurableExport;
      const interactiveCustomTui =
        bug === "bridge allows interactive custom TUI"
          ? e.isInteractive.and(e.isInteractive.not())
          : e.isInteractive.and(e.hasCustomTuiRenderer);
      const hasLegacyBehavior = e.registersProvider.or(e.hasRuntimeHooks).or(e.hasCustomTools);
      const uiOnly = hasLegacyBehavior.not();
      const canBridge =
        bug === "bridge ignores bridgeEnabled false" ? e.bridgeEnabled.or(e.bridgeEnabled.not()) : e.bridgeEnabled;
      const providerOnly = all(e.registersProvider, e.hasRuntimeHooks.not(), e.hasCustomTools.not());

      const disposition = when(
        fabricNative,
        EXT_NATIVE,
        when(
          failed,
          EXT_ISOLATED,
          when(
            durableNative,
            EXT_NATIVE,
            when(
              interactiveCustomTui,
              EXT_ISOLATED,
              when(
                uiOnly,
                bug === "bridge blocks headless UI-only" ? EXT_ISOLATED : EXT_SKIP_UI,
                when(
                  canBridge.not(),
                  EXT_ISOLATED,
                  when(
                    providerOnly,
                    bug === "bridge scopes provider-only per conversation" ? EXT_BRIDGE_SCOPED : EXT_PROVIDER_ONLY,
                    EXT_BRIDGE_SCOPED,
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      const requiresFallback =
        bug === "bridge drops fallback flag" ? disposition.eq(EXT_ISOLATED).and(disposition.ne(EXT_ISOLATED)) : disposition.eq(EXT_ISOLATED);
      return { disposition, requiresFallback };
    });

  // 13. Factory cascading-retry decision for one dependent of the retried root.
  const cascadeRetry = fun("daemon factory cascade retry")
    .inputs({
      cascade: bool,
      childStatus: oneOf(...CASCADE_RETRY_CHILD_STATUSES),
      pendingDeps: nat,
      hasFailedDep: bool,
      onFailure: oneOf(...FACTORY_DAG_POLICIES),
    })
    .returns((e) => {
      const retriable =
        bug === "cascade retry requeues completed child"
          ? e.childStatus.is("DeadLetter").or(e.childStatus.is("Cancelled"), e.childStatus.is("Completed"))
          : e.childStatus.is("DeadLetter").or(e.childStatus.is("Cancelled"));
      const blocked =
        bug === "cascade retry ignores failed upstream dep"
          ? e.hasFailedDep.and(e.hasFailedDep.not())
          : e.hasFailedDep.and(e.onFailure.is("skip").not());
      const enabled = bug === "cascade retry ignores cascade flag" ? e.cascade.or(e.cascade.not()) : e.cascade;
      const noPending = bug === "cascade retry promotes with pending deps" ? e.pendingDeps.atLeast(0) : e.pendingDeps.eq(0);
      const action = when(
        all(enabled, retriable, blocked.not()),
        when(noPending, CR_REQUEUE_QUEUED, CR_REQUEUE_WAITING),
        CR_SKIP,
      );
      return { action };
    });

  // 14. Worktree auto-rebase pre-step preceding the merge queue decision.
  const mergeAutoRebase = fun("daemon merge auto rebase")
    .inputs({
      dryRun: bool,
      autoRebase: bool,
      parentTrackedDirty: bool,
      targetIsAncestor: bool,
      onOwnBranch: bool,
      rebaseSucceeded: bool,
      abortLeftMidRebase: bool,
    })
    .returns((e) => {
      const eligible =
        bug === "rebase ignores dryRun"
          ? e.autoRebase.and(e.parentTrackedDirty.not())
          : all(e.dryRun.not(), e.autoRebase, e.parentTrackedDirty.not());
      const ancestorSkips = bug === "rebase runs when already ancestor" ? e.targetIsAncestor.and(e.targetIsAncestor.not()) : e.targetIsAncestor;
      const ownBranch = bug === "rebase rewrites foreign branch" ? e.onOwnBranch.or(e.onOwnBranch.not()) : e.onOwnBranch;
      const succeeded = bug === "rebase conflict reports success" ? e.rebaseSucceeded.or(e.rebaseSucceeded.not()) : e.rebaseSucceeded;
      const abortFailed = bug === "rebase abort failure swallowed" ? e.abortLeftMidRebase.and(e.abortLeftMidRebase.not()) : e.abortLeftMidRebase;
      const action = when(
        eligible.not(),
        AR_SKIP_NOT_ELIGIBLE,
        when(
          ancestorSkips,
          AR_SKIP_ANCESTOR,
          when(
            ownBranch.not(),
            AR_SKIP_NOT_ELIGIBLE,
            when(succeeded, AR_REBASE_SUCCEEDED, when(abortFailed, AR_ABORT_FAILED_ERROR, AR_ABORTED_PARK_DIVERGED)),
          ),
        ),
      );
      const attemptsRebase = action.eq(AR_REBASE_SUCCEEDED).or(action.eq(AR_ABORTED_PARK_DIVERGED), action.eq(AR_ABORT_FAILED_ERROR));
      return { action, attemptsRebase };
    });

  // 15. RSS backpressure hysteresis: engage at the high watermark, release only at the low watermark.
  const rssBackpressure = fun("daemon rss backpressure")
    .inputs({ active: bool, measured: nat, maxBytes: nat, lowBytes: nat })
    .returns((e) => {
      const bandSafe = e.lowBytes.lt(e.maxBytes);
      const reachedHigh = bug === "rss ignores high watermark" ? e.measured.gt(e.maxBytes) : e.measured.atLeast(e.maxBytes);
      const reachedLow = e.measured.atMost(e.lowBytes);
      const held =
        bug === "rss never releases"
          ? e.active.or(reachedHigh)
          : bug === "rss flaps inside band"
            ? reachedHigh
            : when(e.active, reachedLow.not(), reachedHigh);
      const nextActive = e.maxBytes.gt(0).and(when(bandSafe, held, reachedHigh));
      const changed = nextActive.and(e.active.not()).or(nextActive.not().and(e.active));
      return { nextActive, changed };
    });

  // 16. Factory self-healer bounded dispatch and escalation policy.
  const factoryHealerDecision = fun("daemon factory healer decision")
    .inputs({
      trigger: oneOf(...FACTORY_HEALER_TRIGGERS),
      isHealerJob: bool,
      deterministicAttempts: nat,
      maxDeterministicAttempts: nat,
      llmAttempts: nat,
      maxLlmAttempts: nat,
      breakerOpen: bool,
      allowLlmHeal: bool,
    })
    .returns((e) => {
      const recursive = bug === "healer allows recursive heal" ? no : e.isHealerJob;
      const breakerBlocked = bug === "healer ignores open breaker" ? no : e.breakerOpen;
      const detRoom = e.deterministicAttempts.lt(e.maxDeterministicAttempts);
      const llmRoom =
        bug === "healer exceeds maxLlmAttempts"
          ? e.llmAttempts.atMost(e.maxLlmAttempts)
          : e.llmAttempts.lt(e.maxLlmAttempts);
      const llmPermitted = bug === "healer ignores allowLlmHeal false" ? yes : e.allowLlmHeal;
      const canLlmHeal = llmPermitted.and(llmRoom);
      const isDetOnly = e.trigger.is("DirtyParent").or(e.trigger.is("DeadLetterTransient"));
      const isDiverged = e.trigger.is("Diverged");
      const dirtyBugLlm = bug === "healer uses llm on dirty parent" ? e.trigger.is("DirtyParent").and(canLlmHeal) : no;

      const action = when(
        recursive,
        FHA_SUPPRESS_RECURSIVE,
        when(
          breakerBlocked,
          FHA_DEFER_BREAKER_OPEN,
          when(
            isDetOnly,
            when(detRoom, FHA_RETRY_DETERMINISTIC, when(dirtyBugLlm, FHA_ENQUEUE_LLM_HEAL, FHA_ESCALATE_DECISION)),
            when(
              isDiverged,
              when(detRoom, FHA_RETRY_DETERMINISTIC, when(canLlmHeal, FHA_ENQUEUE_LLM_HEAL, FHA_ESCALATE_DECISION)),
              when(canLlmHeal, FHA_ENQUEUE_LLM_HEAL, FHA_ESCALATE_DECISION),
            ),
          ),
        ),
      );
      const usesLlm = action.eq(FHA_ENQUEUE_LLM_HEAL);
      return { action, usesLlm };
    });

  // 17. Factory circuit breaker lifecycle statechart.
  const breakerC = circuitBreakerChart(bug);
  const breakerRule = breakerC.rule;
  const onBreaker = (name: (typeof BREAKER_EVENTS)[number]) => ({ event }: any) => event.is(name);

  const hardGuardsSpec = (e: any) =>
    all(e.runnerIsDurable, e.transportEligible, e.hasLaunchWrapper.not(), e.hasCustomWorkerPath.not(), e.hasExternalRunner.not());
  const autoGuardsSpec = (e: any) =>
    all(
      e.durableWorkerRecovery.not(),
      e.durableWorkerSession.not(),
      e.hasSessionPins.not(),
      e.extensionsEnabled.and(e.hasThirdPartyExtensions).not(),
      e.autoStart.or(e.liveOwnerPresent),
    );
  const validShardConfigSpec = (e: any) =>
    all(e.maxShards.gt(0), e.openShards.gt(0), e.openShards.atMost(e.maxShards), e.leastLoadedShard.lt(e.openShards));

  return [
    {
      id: "daemonEligibility",
      fun: eligibility,
      decisions: [
        eligibility.law(
          "eligibility_env_precedence: env override determines effectiveMode and absent env preserves configuredMode",
          () => [],
          (o, e) => o.effectiveMode.eq(expectedEffectiveMode(e.configuredMode, e.envOverride)),
        ),
        eligibility.law(
          "eligibility_wrapper_never_bypassed: agents.launchWrapper always refuses shared daemon, even in always mode",
          (e) => e.hasLaunchWrapper,
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_external_runner_dominates: an external registered runner always takes precedence over built-in shared daemon",
          (e) => e.hasExternalRunner,
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_custom_worker_never_hijacked: a custom workerPath always stays on the worker path",
          (e) => e.hasCustomWorkerPath,
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_runner_and_transport_required: shared daemon requires pi-durable runner and an eligible transport",
          () => [],
          (o, e) => o.useSharedDaemon.implies(e.runnerIsDurable.and(e.transportEligible)),
        ),
        eligibility.law(
          "eligibility_off_always_denies: effective mode off always disables shared daemon",
          (e) => expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_OFF),
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_auto_third_party_safe: auto mode falls back when third-party Pi extensions are active",
          (e) => all(expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_AUTO), e.extensionsEnabled, e.hasThirdPartyExtensions),
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_auto_legacy_flags_safe: auto mode falls back when legacy worker-only flags or pins are set",
          (e) =>
            expectedEffectiveMode(e.configuredMode, e.envOverride)
              .eq(MODE_AUTO)
              .and(e.durableWorkerRecovery.or(e.durableWorkerSession, e.hasSessionPins)),
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_auto_child_skills_admitted: auto mode admits child skills when all other guards hold",
          (e) => all(expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_AUTO), hardGuardsSpec(e), autoGuardsSpec(e), e.hasChildSkills),
          (o) => o.useSharedDaemon,
        ),
        eligibility.law(
          "eligibility_auto_liveness_required: auto mode without autoStart refuses when no live daemon owner exists",
          (e) => all(expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_AUTO), e.autoStart.not(), e.liveOwnerPresent.not()),
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_always_complete: always mode admits every pi-durable request meeting hard guards",
          (e) => expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_ALWAYS).and(hardGuardsSpec(e)),
          (o) => o.useSharedDaemon,
        ),
        eligibility.law(
          "eligibility_auto_complete: auto mode admits every eligible request with autoStart or a live daemon",
          (e) => all(expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_AUTO), hardGuardsSpec(e), autoGuardsSpec(e)),
          (o) => o.useSharedDaemon,
        ),
      ],
    },
    {
      id: "daemonShardRouting",
      fun: shardRouting,
      decisions: [
        shardRouting.law(
          "shard_invalid_config_rejected: malformed shard bounds are rejected without opening a shard",
          (e) => validShardConfigSpec(e).not(),
          (o) => o.valid.not().and(o.openNewShard.not()),
        ),
        shardRouting.law(
          "shard_out_of_range_request_rejected: an explicit shard at or above maxShards is rejected",
          (e) => e.requestedValid.and(e.requestedShard.atLeast(e.maxShards)),
          (o) => o.valid.not().and(o.openNewShard.not()),
        ),
        shardRouting.law(
          "shard_valid_bounds_safe: every accepted routing decision picks a shard strictly below maxShards",
          () => [],
          (o, e) => o.valid.implies(o.selectedShard.lt(e.maxShards)),
        ),
        shardRouting.law(
          "shard_explicit_honored: an in-range explicit shard request is honored and flags openNewShard iff not yet open",
          (e) => all(validShardConfigSpec(e), e.requestedValid, e.requestedShard.lt(e.maxShards)),
          (o, e) => all(o.valid, o.selectedShard.eq(e.requestedShard), condEq(o.openNewShard, e.requestedShard.atLeast(e.openShards))),
        ),
        shardRouting.law(
          "shard_spawns_on_pressure: pressure at or above softLimit with room under maxShards opens the next shard",
          (e) => all(validShardConfigSpec(e), e.requestedValid.not(), e.softLimit.gt(0), e.leastLoadedCount.atLeast(e.softLimit), e.openShards.lt(e.maxShards)),
          (o, e) => all(o.valid, o.selectedShard.eq(e.openShards), o.openNewShard),
        ),
        shardRouting.law(
          "shard_reuses_under_limit: below softLimit or at maxShards reuses the least-loaded open shard without spawning",
          (e) =>
            validShardConfigSpec(e).and(
              e.requestedValid.not(),
              e.softLimit.eq(0).or(e.leastLoadedCount.lt(e.softLimit), e.openShards.eq(e.maxShards)),
            ),
          (o, e) => all(o.valid, o.selectedShard.eq(e.leastLoadedShard), o.openNewShard.not()),
        ),
        shardRouting.law(
          "shard_never_exceeds_max: opening a new shard implies openShards is strictly below maxShards",
          () => [],
          (o, e) => o.openNewShard.implies(all(o.valid, e.openShards.lt(e.maxShards), o.selectedShard.lt(e.maxShards))),
        ),
      ],
    },
    {
      id: "daemonAuthGate",
      fun: authGate,
      decisions: [
        authGate.law(
          "auth_closing_refuses_all: a closing daemon refuses every frame and marks the connection for close",
          (e) => e.closing,
          (o) => all(o.allowed.not(), o.nextAuthenticated.not(), o.closeConnection),
        ),
        authGate.law(
          "auth_unauthenticated_requires_hello: unauthenticated non-hello RPCs are always rejected without authenticating",
          (e) => e.authenticated.not().and(e.isHello.not()),
          (o) => o.allowed.not().and(o.nextAuthenticated.not()),
        ),
        authGate.law(
          "auth_hello_valid_complete: an open hello with matching protocol and token is allowed and authenticates the client",
          (e) => all(e.closing.not(), e.isHello, e.protocolMatches, e.tokenMatches),
          (o) => all(o.allowed, o.nextAuthenticated, o.closeConnection.not()),
        ),
        authGate.law(
          "auth_bad_hello_closes: any hello with wrong protocol or wrong token is refused and closes the connection",
          (e) => e.isHello.and(e.protocolMatches.not().or(e.tokenMatches.not())),
          (o) => all(o.allowed.not(), o.nextAuthenticated.not(), o.closeConnection),
        ),
        authGate.law(
          "auth_authenticated_rpc_allowed: an authenticated open connection admits non-hello RPCs and stays authenticated",
          (e) => all(e.closing.not(), e.authenticated, e.isHello.not()),
          (o) => all(o.allowed, o.nextAuthenticated, o.closeConnection.not()),
        ),
        authGate.law(
          "auth_never_authenticates_on_bad_token: transitioning from unauthenticated to authenticated requires matching protocol and token",
          () => [],
          (o, e) => o.nextAuthenticated.and(e.authenticated.not()).implies(all(e.closing.not(), e.isHello, e.protocolMatches, e.tokenMatches)),
        ),
      ],
    },
    {
      id: "daemonApprovalStep",
      rule: appRule,
      chart: appChart,
      stepLaws: [
        appRule.stepLaw(
          "approval_write_policy_dominates: writeDenied on an initial request always transitions to Denied with Block",
          (b, a) => b.phase.eq(APP_NONE).and(b.writeDenied).implies(a.phase.eq(APP_DENIED).and(a.action.eq(ACT_BLOCK))),
          onApp("Request"),
        ),
        appRule.stepLaw(
          "approval_auto_allow_exact: allowed non-prompting or nested initial requests transition to Approved with Allow",
          (b, a) =>
            all(b.phase.eq(APP_NONE), b.writeDenied.not(), b.requiresApproval.not().or(b.isNested)).implies(
              a.phase.eq(APP_APPROVED).and(a.action.eq(ACT_ALLOW)),
            ),
          onApp("Request"),
        ),
        appRule.stepLaw(
          "approval_ask_parks: top-level mutating initial requests requiring approval transition to Pending with Park",
          (b, a) =>
            all(b.phase.eq(APP_NONE), b.writeDenied.not(), b.requiresApproval, b.isNested.not()).implies(
              a.phase.eq(APP_PENDING).and(a.action.eq(ACT_PARK)),
            ),
          onApp("Request"),
        ),
        appRule.stepLaw(
          "approval_pending_approve_exact: Approve moves Pending to Approved with Allow and is a Noop from every other state",
          (b, a) =>
            b.phase
              .eq(APP_PENDING)
              .implies(a.phase.eq(APP_APPROVED).and(a.action.eq(ACT_ALLOW)))
              .and(b.phase.ne(APP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(ACT_NOOP)))),
          onApp("Approve"),
        ),
        appRule.stepLaw(
          "approval_pending_deny_exact: Deny moves Pending to Denied with Block and is a Noop from every other state",
          (b, a) =>
            b.phase
              .eq(APP_PENDING)
              .implies(a.phase.eq(APP_DENIED).and(a.action.eq(ACT_BLOCK)))
              .and(b.phase.ne(APP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(ACT_NOOP)))),
          onApp("Deny"),
        ),
        appRule.stepLaw(
          "approval_pending_expire_exact: Expire moves Pending to Expired with Block and is a Noop from every other state",
          (b, a) =>
            b.phase
              .eq(APP_PENDING)
              .implies(a.phase.eq(APP_EXPIRED).and(a.action.eq(ACT_BLOCK)))
              .and(b.phase.ne(APP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(ACT_NOOP)))),
          onApp("Expire"),
        ),
        appRule.stepLaw(
          "approval_terminal_final: Approved, Denied, and Expired never change state on any event",
          (b, a) =>
            b.phase
              .eq(APP_APPROVED)
              .or(b.phase.eq(APP_DENIED), b.phase.eq(APP_EXPIRED))
              .implies(a.phase.eq(b.phase).and(a.action.eq(ACT_NOOP))),
        ),
      ],
    },
    {
      id: "daemonIdleStep",
      rule: idleRule,
      chart: idleC,
      laws: [
        idleRule.law(
          "idle_armed_requires_empty: IdleArmed holds only with zero clients, zero active runs, zero factory pins, and positive idleExitMs",
          (s) =>
            s.phase
              .eq(IDLE_ARMED)
              .implies(all(s.clients.eq(0), s.activeRuns.eq(0), s.factoryPins.eq(0), s.idleExitMs.gt(0))),
        ),
      ],
      stepLaws: [
        idleRule.stepLaw(
          "idle_never_closes_while_busy: Tick never closes or arms idle when clients, activeRuns, or factoryPins remain",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .and(b.clients.gt(0).or(b.activeRuns.gt(0), b.factoryPins.gt(0)))
              .implies(all(a.shouldClose.not(), a.phase.eq(IDLE_RUNNING))),
          onIdle("Tick"),
        ),
        idleRule.stepLaw(
          "idle_zero_disables_auto_exit: Tick never closes or arms idle when idleExitMs is zero",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .and(b.idleExitMs.eq(0))
              .implies(all(a.shouldClose.not(), a.phase.eq(IDLE_RUNNING))),
          onIdle("Tick"),
        ),
        idleRule.stepLaw(
          "idle_arms_when_empty: Tick from empty Running with positive idleExitMs arms idle without closing",
          (b, a) =>
            all(b.phase.eq(IDLE_RUNNING), b.clients.eq(0), b.activeRuns.eq(0), b.factoryPins.eq(0), b.idleExitMs.gt(0)).implies(
              all(a.phase.eq(IDLE_ARMED), a.idleSince.eq(b.now), a.shouldClose.not()),
            ),
          onIdle("Tick"),
        ),
        idleRule.stepLaw(
          "idle_closes_only_after_deadline: Tick from empty IdleArmed closes iff now reaches idleSince + idleExitMs",
          (b, a) =>
            all(b.phase.eq(IDLE_ARMED), b.clients.eq(0), b.activeRuns.eq(0), b.factoryPins.eq(0), b.idleExitMs.gt(0)).implies(
              b.now
                .atLeast(b.idleSince.plus(b.idleExitMs))
                .implies(a.phase.eq(IDLE_CLOSING).and(a.shouldClose))
                .and(
                  b.now
                    .lt(b.idleSince.plus(b.idleExitMs))
                    .implies(all(a.phase.eq(IDLE_ARMED), a.idleSince.eq(b.idleSince), a.shouldClose.not())),
                ),
            ),
          onIdle("Tick"),
        ),
        idleRule.stepLaw(
          "idle_connect_exact: ClientConnect on an open daemon increments clients by one and returns to Running",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(
                all(
                  a.phase.eq(IDLE_RUNNING),
                  a.clients.eq(b.clients.plus(1)),
                  a.activeRuns.eq(b.activeRuns),
                  a.factoryPins.eq(b.factoryPins),
                  a.shouldClose.not(),
                ),
              ),
          onIdle("ClientConnect"),
        ),
        idleRule.stepLaw(
          "idle_disconnect_exact: ClientDisconnect decrements positive clients without underflow",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(
                b.clients
                  .atLeast(1)
                  .implies(
                    all(
                      a.phase.eq(IDLE_RUNNING),
                      a.clients.eq(b.clients.minus(1)),
                      a.factoryPins.eq(b.factoryPins),
                      a.shouldClose.not(),
                    ),
                  )
                  .and(b.clients.eq(0).implies(all(a.clients.eq(0), a.factoryPins.eq(b.factoryPins), a.shouldClose.not()))),
              ),
          onIdle("ClientDisconnect"),
        ),
        idleRule.stepLaw(
          "idle_run_start_exact: RunStart on an open daemon increments activeRuns by one and returns to Running",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(
                all(
                  a.phase.eq(IDLE_RUNNING),
                  a.activeRuns.eq(b.activeRuns.plus(1)),
                  a.clients.eq(b.clients),
                  a.factoryPins.eq(b.factoryPins),
                  a.shouldClose.not(),
                ),
              ),
          onIdle("RunStart"),
        ),
        idleRule.stepLaw(
          "idle_run_end_exact: RunEnd decrements positive activeRuns without underflow",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(
                b.activeRuns
                  .atLeast(1)
                  .implies(
                    all(
                      a.phase.eq(IDLE_RUNNING),
                      a.activeRuns.eq(b.activeRuns.minus(1)),
                      a.factoryPins.eq(b.factoryPins),
                      a.shouldClose.not(),
                    ),
                  )
                  .and(b.activeRuns.eq(0).implies(all(a.activeRuns.eq(0), a.factoryPins.eq(b.factoryPins), a.shouldClose.not()))),
              ),
          onIdle("RunEnd"),
        ),
        idleRule.stepLaw(
          "idle_set_factory_pins_exact: SetFactoryPins on an open daemon sets factoryPins, returns to Running, and prevents closing",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(
                all(
                  a.phase.eq(IDLE_RUNNING),
                  a.factoryPins.eq(b.pins),
                  a.clients.eq(b.clients),
                  a.activeRuns.eq(b.activeRuns),
                  a.shouldClose.not(),
                ),
              ),
          onIdle("SetFactoryPins"),
        ),
        idleRule.stepLaw(
          "idle_shutdown_closes: Shutdown on an open daemon always transitions to Closing with shouldClose",
          (b, a) => b.phase.ne(IDLE_CLOSING).implies(a.phase.eq(IDLE_CLOSING).and(a.shouldClose)),
          onIdle("Shutdown"),
        ),
        idleRule.stepLaw(
          "idle_closing_final: once Closing, no event reopens the daemon or fires a second shouldClose",
          (b, a) =>
            b.phase
              .eq(IDLE_CLOSING)
              .implies(
                all(
                  a.phase.eq(IDLE_CLOSING),
                  a.clients.eq(b.clients),
                  a.activeRuns.eq(b.activeRuns),
                  a.factoryPins.eq(b.factoryPins),
                  a.shouldClose.not(),
                ),
              ),
        ),
      ],
    },
    {
      id: "daemonExtensionBridge",
      fun: extensionBridge,
      decisions: [
        extensionBridge.law(
          "ext_bridge_fabric_native: pi-fabric itself is always handled natively and never double-loaded",
          (e) => e.isFabric,
          (o) => o.disposition.eq(EXT_NATIVE).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_load_failure_fails_closed: unreadable or broken third-party extensions always require isolated fallback",
          (e) => [e.isFabric.not(), e.loadFailed],
          (o) => o.disposition.eq(EXT_ISOLATED).and(o.requiresFallback),
        ),
        extensionBridge.law(
          "ext_bridge_durable_export_native: healthy extensions exporting native pi-durable modules run natively without shims",
          (e) => [e.isFabric.not(), e.loadFailed.not(), e.hasDurableExport],
          (o) => o.disposition.eq(EXT_NATIVE).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_interactive_tui_isolates: interactive sessions with custom TUI renderers require isolated fallback",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.isInteractive,
            e.hasCustomTuiRenderer,
          ],
          (o) => o.disposition.eq(EXT_ISOLATED).and(o.requiresFallback),
        ),
        extensionBridge.law(
          "ext_bridge_ui_only_skips: UI-only extensions without providers, tools, or runtime hooks never force headless fallback",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.isInteractive.and(e.hasCustomTuiRenderer).not(),
            e.registersProvider.not(),
            e.hasRuntimeHooks.not(),
            e.hasCustomTools.not(),
          ],
          (o) => o.disposition.eq(EXT_SKIP_UI).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_disabled_isolates_legacy: disabling the bridge forces legacy provider, tool, or hook extensions to fall back",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.registersProvider.or(e.hasRuntimeHooks).or(e.hasCustomTools),
            e.bridgeEnabled.not(),
          ],
          (o) => o.disposition.eq(EXT_ISOLATED).and(o.requiresFallback),
        ),
        extensionBridge.law(
          "ext_bridge_provider_only_shared: provider-only legacy extensions share once per shard when bridging is enabled",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.isInteractive.and(e.hasCustomTuiRenderer).not(),
            e.bridgeEnabled,
            e.registersProvider,
            e.hasRuntimeHooks.not(),
            e.hasCustomTools.not(),
          ],
          (o) => o.disposition.eq(EXT_PROVIDER_ONLY).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_runtime_scoped: legacy runtime-hook or custom-tool extensions use the per-conversation scoped bridge",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.isInteractive.and(e.hasCustomTuiRenderer).not(),
            e.bridgeEnabled,
            e.hasRuntimeHooks.or(e.hasCustomTools),
          ],
          (o) => o.disposition.eq(EXT_BRIDGE_SCOPED).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_fallback_exact: requiresFallback holds if and only if disposition is RequireIsolatedWorker",
          () => [],
          (o) => condEq(o.requiresFallback, o.disposition.eq(EXT_ISOLATED)),
        ),
      ],
    },
    {
      id: "daemonUiPromptStep",
      rule: uiPromptRule,
      chart: uiPromptC,
      stepLaws: [
        uiPromptRule.stepLaw(
          "ui_prompt_headless_never_parks: Request from None without an interactive client immediately aborts to Cancelled",
          (b, a) =>
            all(b.phase.eq(UIP_NONE), b.hasInteractiveClient.not()).implies(
              a.phase.eq(UIP_CANCELLED).and(a.action.eq(UIA_ABORT)),
            ),
          onUiPrompt("Request"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_interactive_dispatches: Request from None with an interactive client transitions to Pending with Dispatch",
          (b, a) =>
            all(b.phase.eq(UIP_NONE), b.hasInteractiveClient).implies(
              a.phase.eq(UIP_PENDING).and(a.action.eq(UIA_DISPATCH)),
            ),
          onUiPrompt("Request"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_answer_requires_owner: Answer moves Pending to Resolved with Complete iff clientMatches, and is a Noop otherwise",
          (b, a) =>
            b.phase
              .eq(UIP_PENDING)
              .and(b.clientMatches)
              .implies(a.phase.eq(UIP_RESOLVED).and(a.action.eq(UIA_COMPLETE)))
              .and(
                b.phase
                  .ne(UIP_PENDING)
                  .or(b.clientMatches.not())
                  .implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP))),
              ),
          onUiPrompt("Answer"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_owner_disconnect_aborts: ClientDisconnect moves Pending to Cancelled with Abort iff clientMatches",
          (b, a) =>
            b.phase
              .eq(UIP_PENDING)
              .and(b.clientMatches)
              .implies(a.phase.eq(UIP_CANCELLED).and(a.action.eq(UIA_ABORT)))
              .and(
                b.phase
                  .ne(UIP_PENDING)
                  .or(b.clientMatches.not())
                  .implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP))),
              ),
          onUiPrompt("ClientDisconnect"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_cancel_aborts_pending: Cancel moves Pending to Cancelled with Abort iff clientMatches, and is a Noop otherwise",
          (b, a) =>
            b.phase
              .eq(UIP_PENDING)
              .and(b.clientMatches)
              .implies(a.phase.eq(UIP_CANCELLED).and(a.action.eq(UIA_ABORT)))
              .and(
                b.phase
                  .ne(UIP_PENDING)
                  .or(b.clientMatches.not())
                  .implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP))),
              ),
          onUiPrompt("Cancel"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_timeout_aborts_pending: Timeout moves Pending to Cancelled with Abort and is a Noop otherwise",
          (b, a) =>
            b.phase
              .eq(UIP_PENDING)
              .implies(a.phase.eq(UIP_CANCELLED).and(a.action.eq(UIA_ABORT)))
              .and(b.phase.ne(UIP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP)))),
          onUiPrompt("Timeout"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_terminal_final: once Resolved or Cancelled, no event changes phase or fires a non-Noop action",
          (b, a) =>
            b.phase
              .eq(UIP_RESOLVED)
              .or(b.phase.eq(UIP_CANCELLED))
              .implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP))),
        ),
      ],
    },
    {
      id: "daemonFactoryJobStep",
      rule: factoryJobRule,
      chart: factoryJobC,
      laws: [
        factoryJobRule.law(
          "job_attempts_bounded: attempts never exceed maxAttempts when positive and Claimed, Running, and RetryWait keep attempts < maxAttempts",
          (s) =>
            s.maxAttempts.gt(0).implies(
              all(
                s.attempts.atMost(s.maxAttempts),
                s.phase
                  .eq(JOB_CLAIMED)
                  .or(s.phase.eq(JOB_RUNNING), s.phase.eq(JOB_RETRY_WAIT))
                  .implies(s.attempts.lt(s.maxAttempts)),
              ),
            ),
        ),
      ],
      stepLaws: [
        factoryJobRule.stepLaw(
          "job_claim_requires_queued_and_budget: Claim moves Queued to Claimed only when attempts < maxAttempts and is Noop from DeadLetter",
          (b, a) =>
            b.phase
              .eq(JOB_QUEUED)
              .and(b.attempts.lt(b.maxAttempts))
              .implies(all(a.phase.eq(JOB_CLAIMED), a.attempts.eq(b.attempts), a.action.eq(JA_NOOP)))
              .and(
                b.phase
                  .ne(JOB_QUEUED)
                  .or(b.attempts.atLeast(b.maxAttempts))
                  .implies(all(a.phase.eq(b.phase), a.attempts.eq(b.attempts), a.action.eq(JA_NOOP))),
              ),
          onJob("Claim"),
        ),
        factoryJobRule.stepLaw(
          "job_start_requires_claimed: Start moves Claimed to Running with Dispatch and is Noop otherwise",
          (b, a) =>
            b.phase
              .eq(JOB_CLAIMED)
              .implies(all(a.phase.eq(JOB_RUNNING), a.attempts.eq(b.attempts), a.action.eq(JA_DISPATCH)))
              .and(b.phase.ne(JOB_CLAIMED).implies(all(a.phase.eq(b.phase), a.attempts.eq(b.attempts), a.action.eq(JA_NOOP)))),
          onJob("Start"),
        ),
        factoryJobRule.stepLaw(
          "job_complete_requires_running: Complete moves Running to Completed with RecordComplete and is Noop otherwise",
          (b, a) =>
            b.phase
              .eq(JOB_RUNNING)
              .implies(all(a.phase.eq(JOB_COMPLETED), a.attempts.eq(b.attempts), a.action.eq(JA_RECORD_COMPLETE)))
              .and(b.phase.ne(JOB_RUNNING).implies(all(a.phase.eq(b.phase), a.attempts.eq(b.attempts), a.action.eq(JA_NOOP)))),
          onJob("Complete"),
        ),
        factoryJobRule.stepLaw(
          "job_fail_routes_by_max_attempts: Fail increments attempts and moves inflight jobs to RetryWait iff attempts + 1 < maxAttempts else DeadLetter",
          (b, a) =>
            b.phase
              .eq(JOB_CLAIMED)
              .or(b.phase.eq(JOB_RUNNING))
              .implies(
                b.attempts
                  .plus(1)
                  .lt(b.maxAttempts)
                  .implies(all(a.phase.eq(JOB_RETRY_WAIT), a.attempts.eq(b.attempts.plus(1)), a.action.eq(JA_SCHEDULE_RETRY)))
                  .and(
                    b.attempts
                      .plus(1)
                      .atLeast(b.maxAttempts)
                      .implies(all(a.phase.eq(JOB_DEAD_LETTER), a.attempts.eq(b.attempts.plus(1)), a.action.eq(JA_DEAD_LETTER))),
                  ),
              ),
          onJob("Fail"),
        ),
        factoryJobRule.stepLaw(
          "job_recover_advances_attempts_and_routes: Recover increments attempts and moves inflight jobs to RetryWait or DeadLetter by maxAttempts",
          (b, a) =>
            b.phase
              .eq(JOB_CLAIMED)
              .or(b.phase.eq(JOB_RUNNING))
              .implies(
                b.attempts
                  .plus(1)
                  .lt(b.maxAttempts)
                  .implies(all(a.phase.eq(JOB_RETRY_WAIT), a.attempts.eq(b.attempts.plus(1)), a.action.eq(JA_SCHEDULE_RETRY)))
                  .and(
                    b.attempts
                      .plus(1)
                      .atLeast(b.maxAttempts)
                      .implies(all(a.phase.eq(JOB_DEAD_LETTER), a.attempts.eq(b.attempts.plus(1)), a.action.eq(JA_DEAD_LETTER))),
                  ),
              ),
          onJob("Recover"),
        ),
        factoryJobRule.stepLaw(
          "job_terminal_final: once Completed, DeadLetter, or Cancelled, no event changes state or attempts",
          (b, a) =>
            b.phase
              .eq(JOB_COMPLETED)
              .or(b.phase.eq(JOB_DEAD_LETTER), b.phase.eq(JOB_CANCELLED))
              .implies(all(a.phase.eq(b.phase), a.attempts.eq(b.attempts), a.action.eq(JA_NOOP))),
        ),
      ],
    },
    {
      id: "daemonVerifyGateStep",
      rule: verifyGateRule,
      chart: verifyGateC,
      laws: [
        verifyGateRule.law(
          "verify_fix_rounds_bounded: fixRounds never exceeds maxFixRounds",
          (s) => s.fixRounds.atMost(s.maxFixRounds),
        ),
      ],
      stepLaws: [
        verifyGateRule.stepLaw(
          "verify_no_gate_passes_immediately: Idle transitions to Passed with SettlePass when hasVerify is false, or Verifying when true",
          (b, a) =>
            b.phase
              .eq(VG_IDLE)
              .implies(
                b.hasVerify
                  .not()
                  .implies(all(a.phase.eq(VG_PASSED), a.fixRounds.eq(b.fixRounds), a.action.eq(VGA_SETTLE_PASS)))
                  .and(
                    b.hasVerify.implies(
                      all(a.phase.eq(VG_VERIFYING), a.fixRounds.eq(b.fixRounds), a.action.eq(VGA_NOOP)),
                    ),
                  ),
              ),
          onVerify("Evaluate"),
        ),
        verifyGateRule.stepLaw(
          "verify_pass_settles_pass: Verifying with passed and untampered oracle moves to Passed with SettlePass",
          (b, a) =>
            b.phase
              .eq(VG_VERIFYING)
              .and(b.passed, b.oracleTampered.not())
              .implies(all(a.phase.eq(VG_PASSED), a.fixRounds.eq(b.fixRounds), a.action.eq(VGA_SETTLE_PASS))),
          onVerify("Evaluate"),
        ),
        verifyGateRule.stepLaw(
          "verify_tampered_never_passes: Verifying with tampered oracle never settles as Passed or SettlePass",
          (b, a) =>
            all(b.phase.eq(VG_VERIFYING), b.oracleTampered).implies(
              a.phase.ne(VG_PASSED).and(a.action.ne(VGA_SETTLE_PASS)),
            ),
          onVerify("Evaluate"),
        ),
        verifyGateRule.stepLaw(
          "verify_tampered_within_cap_dispatches_fix: tampered oracle with remaining fixRounds enters Repairing, increments fixRounds, and emits DispatchFix",
          (b, a) =>
            all(b.phase.eq(VG_VERIFYING), b.oracleTampered, b.fixRounds.lt(b.maxFixRounds)).implies(
              all(a.phase.eq(VG_REPAIRING), a.fixRounds.eq(b.fixRounds.plus(1)), a.action.eq(VGA_DISPATCH_FIX)),
            ),
          onVerify("Evaluate"),
        ),
        verifyGateRule.stepLaw(
          "verify_fail_within_cap_dispatches_fix: failing verify with remaining fixRounds enters Repairing, increments fixRounds, and emits DispatchFix",
          (b, a) =>
            all(b.phase.eq(VG_VERIFYING), b.passed.not(), b.fixRounds.lt(b.maxFixRounds)).implies(
              all(a.phase.eq(VG_REPAIRING), a.fixRounds.eq(b.fixRounds.plus(1)), a.action.eq(VGA_DISPATCH_FIX)),
            ),
          onVerify("Evaluate"),
        ),
        verifyGateRule.stepLaw(
          "verify_fail_at_cap_settles_fail: failing verify at maxFixRounds enters Failed with SettleFail",
          (b, a) =>
            all(b.phase.eq(VG_VERIFYING), b.passed.not(), b.fixRounds.atLeast(b.maxFixRounds)).implies(
              all(a.phase.eq(VG_FAILED), a.fixRounds.eq(b.fixRounds), a.action.eq(VGA_SETTLE_FAIL)),
            ),
          onVerify("Evaluate"),
        ),
        verifyGateRule.stepLaw(
          "verify_repair_returns_to_verifying: RepairDone moves Repairing back to Verifying without changing fixRounds",
          (b, a) =>
            b.phase
              .eq(VG_REPAIRING)
              .implies(all(a.phase.eq(VG_VERIFYING), a.fixRounds.eq(b.fixRounds), a.action.eq(VGA_NOOP))),
          onVerify("RepairDone"),
        ),
        verifyGateRule.stepLaw(
          "verify_terminal_final: once Passed or Failed, no event changes phase or fixRounds",
          (b, a) =>
            b.phase
              .eq(VG_PASSED)
              .or(b.phase.eq(VG_FAILED))
              .implies(all(a.phase.eq(b.phase), a.fixRounds.eq(b.fixRounds), a.action.eq(VGA_NOOP))),
        ),
      ],
    },
    {
      id: "daemonMergeQueueDecision",
      fun: mergeQueue,
      decisions: [
        mergeQueue.law(
          "merge_missing_lease_rejected: absent lease always yields RejectMissingLease",
          (e) => e.hasLease.not(),
          (o) => o.action.eq(MQ_REJECT_MISSING_LEASE),
        ),
        mergeQueue.law(
          "merge_dirty_worktree_requires_autocommit: dirty worktree without autoCommit never settles or merges",
          (e) => all(e.hasLease, e.worktreeDirty, e.autoCommit.not()),
          (o) => o.action.eq(MQ_REJECT_WORKTREE_DIRTY),
        ),
        mergeQueue.law(
          "merge_diverged_parks: ff-only divergence parks before dryRun or merge when worktree is clean or autoCommitted",
          (e) => all(e.hasLease, e.worktreeDirty.not().or(e.autoCommit), e.ffOnlyDiverged),
          (o) => o.action.eq(MQ_PARK_DIVERGED),
        ),
        mergeQueue.law(
          "merge_conflicts_never_ready: merge conflicts always yield ParkConflicts when admitted past diverged check",
          (e) => all(e.hasLease, e.worktreeDirty.not().or(e.autoCommit), e.ffOnlyDiverged.not(), e.hasConflicts),
          (o) => o.action.eq(MQ_PARK_CONFLICTS),
        ),
        mergeQueue.law(
          "merge_post_verify_failure_parks: failed post-merge verify always yields ParkPostMergeVerifyFailed when admitted past conflict checks",
          (e) =>
            all(
              e.hasLease,
              e.worktreeDirty.not().or(e.autoCommit),
              e.ffOnlyDiverged.not(),
              e.hasConflicts.not(),
              e.requiresPostMergeVerify,
              e.postMergeVerifyPassed.not(),
            ),
          (o) => o.action.eq(MQ_PARK_POST_MERGE_VERIFY_FAILED),
        ),
        mergeQueue.law(
          "merge_ready_requires_post_verify: MergeReady, AutoCommitThenMerge, and DryRunOk require post-merge verify to be unrequired or passed",
          () => [],
          (o, e) =>
            o.action
              .eq(MQ_MERGE_READY)
              .or(o.action.eq(MQ_AUTO_COMMIT_THEN_MERGE), o.action.eq(MQ_DRY_RUN_OK))
              .implies(e.requiresPostMergeVerify.not().or(e.postMergeVerifyPassed)),
        ),
        mergeQueue.law(
          "merge_dry_run_safe: clean or autoCommit dryRun without divergence/conflicts/post-verify failure returns DryRunOk even on dirty parent",
          (e) =>
            all(
              e.hasLease,
              e.worktreeDirty.not().or(e.autoCommit),
              e.ffOnlyDiverged.not(),
              e.hasConflicts.not(),
              e.requiresPostMergeVerify.not().or(e.postMergeVerifyPassed),
              e.dryRun,
            ),
          (o) => o.action.eq(MQ_DRY_RUN_OK),
        ),
        mergeQueue.law(
          "merge_dirty_parent_parks: uncommitted tracked edits in parent always yield ParkParentDirty before merging",
          (e) =>
            all(
              e.hasLease,
              e.worktreeDirty.not().or(e.autoCommit),
              e.ffOnlyDiverged.not(),
              e.hasConflicts.not(),
              e.requiresPostMergeVerify.not().or(e.postMergeVerifyPassed),
              e.dryRun.not(),
              e.parentTrackedDirty,
            ),
          (o) => o.action.eq(MQ_PARK_PARENT_DIRTY),
        ),
        mergeQueue.law(
          "merge_clean_ready: clean non-conflicting state yields AutoCommitThenMerge iff worktreeDirty else MergeReady",
          (e) =>
            all(
              e.hasLease,
              e.worktreeDirty.not().or(e.autoCommit),
              e.ffOnlyDiverged.not(),
              e.hasConflicts.not(),
              e.requiresPostMergeVerify.not().or(e.postMergeVerifyPassed),
              e.dryRun.not(),
              e.parentTrackedDirty.not(),
            ),
          (o, e) =>
            when(e.worktreeDirty, o.action.eq(MQ_AUTO_COMMIT_THEN_MERGE), o.action.eq(MQ_MERGE_READY)),
        ),
      ],
    },
    {
      id: "daemonCircuitBreakerDecision",
      fun: circuitBreaker,
      decisions: [
        circuitBreaker.law(
          "cb_open_before_cooldown_denies: open breaker before cooldown elapses always yields DenyOpen",
          (e) => all(e.isOpen, e.cooldownElapsed.not()),
          (o) => o.action.eq(CB_DENY_OPEN),
        ),
        circuitBreaker.law(
          "cb_spend_never_allows_or_probes: exceeded rolling spend never yields Allow or AllowHalfOpenProbe",
          (e) => e.windowSpendExceeded,
          (o) => o.action.ne(CB_ALLOW).and(o.action.ne(CB_ALLOW_HALF_OPEN_PROBE)),
        ),
        circuitBreaker.law(
          "cb_spend_trips_limit: exceeded rolling spend when not open-before-cooldown always yields TripSpendLimit",
          (e) => all(e.isOpen.not().or(e.cooldownElapsed), e.windowSpendExceeded),
          (o) => o.action.eq(CB_TRIP_SPEND_LIMIT),
        ),
        circuitBreaker.law(
          "cb_closed_failure_limit_trips: closed breaker within spend limit at or above positive failure threshold yields TripFailureLimit",
          (e) =>
            all(
              e.isOpen.not(),
              e.windowSpendExceeded.not(),
              e.maxConsecutiveFailures.gt(0),
              e.consecutiveFailures.atLeast(e.maxConsecutiveFailures),
            ),
          (o) => o.action.eq(CB_TRIP_FAILURE_LIMIT),
        ),
        circuitBreaker.law(
          "cb_rate_limit_trips: healthy failure/spend state at or above positive trigger rate limit yields TripRateLimit",
          (e) =>
            all(
              e.isOpen.not().or(e.cooldownElapsed),
              e.windowSpendExceeded.not(),
              e.isOpen.or(
                e.maxConsecutiveFailures.eq(0),
                e.consecutiveFailures.lt(e.maxConsecutiveFailures),
              ),
              e.maxTriggersPerWindow.gt(0),
              e.windowTriggers.atLeast(e.maxTriggersPerWindow),
            ),
          (o) => o.action.eq(CB_TRIP_RATE_LIMIT),
        ),
        circuitBreaker.law(
          "cb_half_open_probes_when_healthy: open breaker after cooldown within spend and rate limits yields AllowHalfOpenProbe",
          (e) =>
            all(
              e.isOpen,
              e.cooldownElapsed,
              e.windowSpendExceeded.not(),
              e.maxTriggersPerWindow.eq(0).or(e.windowTriggers.lt(e.maxTriggersPerWindow)),
            ),
          (o) => o.action.eq(CB_ALLOW_HALF_OPEN_PROBE),
        ),
        circuitBreaker.law(
          "cb_closed_healthy_allows: closed breaker within spend, failure, and rate limits yields Allow",
          (e) =>
            all(
              e.isOpen.not(),
              e.windowSpendExceeded.not(),
              e.maxConsecutiveFailures.eq(0).or(e.consecutiveFailures.lt(e.maxConsecutiveFailures)),
              e.maxTriggersPerWindow.eq(0).or(e.windowTriggers.lt(e.maxTriggersPerWindow)),
            ),
          (o) => o.action.eq(CB_ALLOW),
        ),
        circuitBreaker.law(
          "cb_allow_requires_closed_and_healthy: Allow requires closed breaker and all limits healthy or disabled",
          () => [],
          (o, e) =>
            o.action.eq(CB_ALLOW).implies(
              all(
                e.isOpen.not(),
                e.windowSpendExceeded.not(),
                e.maxConsecutiveFailures.eq(0).or(e.consecutiveFailures.lt(e.maxConsecutiveFailures)),
                e.maxTriggersPerWindow.eq(0).or(e.windowTriggers.lt(e.maxTriggersPerWindow)),
              ),
            ),
        ),
        circuitBreaker.law(
          "cb_probe_requires_open_cooldown_and_healthy: AllowHalfOpenProbe requires open breaker after cooldown with spend and rate limits healthy",
          () => [],
          (o, e) =>
            o.action.eq(CB_ALLOW_HALF_OPEN_PROBE).implies(
              all(
                e.isOpen,
                e.cooldownElapsed,
                e.windowSpendExceeded.not(),
                e.maxTriggersPerWindow.eq(0).or(e.windowTriggers.lt(e.maxTriggersPerWindow)),
              ),
            ),
        ),
      ],
    },
    {
      id: "daemonFactoryDagStep",
      rule: factoryDagRule,
      chart: factoryDagC,
      stepLaws: [
        factoryDagRule.stepLaw(
          "dag_evaluate_waiting_when_pending: Evaluate keeps WaitingDeps when pendingDeps > 0 and no blocking failure exists",
          (b, a) =>
            all(
              b.phase.eq(DAG_WAITING_DEPS),
              b.hasFailedDep.not().or(b.onFailure.is("skip")),
              b.pendingDeps.gt(0),
            ).implies(all(a.phase.eq(DAG_WAITING_DEPS), a.pendingDeps.eq(b.pendingDeps), a.action.eq(DA_NOOP))),
          onDag("Evaluate"),
        ),
        factoryDagRule.stepLaw(
          "dag_evaluate_promotes_when_ready: Evaluate promotes WaitingDeps to Ready with PromoteQueued when pendingDeps == 0 and no blocking failure exists",
          (b, a) =>
            all(
              b.phase.eq(DAG_WAITING_DEPS),
              b.hasFailedDep.not().or(b.onFailure.is("skip")),
              b.pendingDeps.eq(0),
            ).implies(all(a.phase.eq(DAG_READY), a.pendingDeps.eq(0), a.action.eq(DA_PROMOTE_QUEUED))),
          onDag("Evaluate"),
        ),
        factoryDagRule.stepLaw(
          "dag_dep_completed_advances_or_promotes: DependencyCompleted without blocking failure decrements pendingDeps or promotes to Ready at <= 1",
          (b, a) =>
            all(
              b.phase.eq(DAG_WAITING_DEPS),
              b.hasFailedDep.not().or(b.onFailure.is("skip")),
            ).implies(
              b.pendingDeps
                .gt(1)
                .implies(all(a.phase.eq(DAG_WAITING_DEPS), a.pendingDeps.eq(b.pendingDeps.minus(1)), a.action.eq(DA_NOOP)))
                .and(
                  b.pendingDeps
                    .atMost(1)
                    .implies(all(a.phase.eq(DAG_READY), a.pendingDeps.eq(0), a.action.eq(DA_PROMOTE_QUEUED))),
                ),
            ),
          onDag("DependencyCompleted"),
        ),
        factoryDagRule.stepLaw(
          "dag_dep_failed_cascades_on_fail_or_block: DependencyFailed with fail or block policy transitions WaitingDeps to Blocked with CascadeFail",
          (b, a) =>
            all(b.phase.eq(DAG_WAITING_DEPS), b.onFailure.is("skip").not()).implies(
              all(a.phase.eq(DAG_BLOCKED), a.action.eq(DA_CASCADE_FAIL)),
            ),
          onDag("DependencyFailed"),
        ),
        factoryDagRule.stepLaw(
          "dag_blocking_failure_never_promotes: non-Cancel events with a blocking failure transition WaitingDeps to Blocked and never Ready",
          (b, a) =>
            all(
              b.phase.eq(DAG_WAITING_DEPS),
              b.event.is("Cancel").not(),
              b.onFailure.is("skip").not(),
              b.hasFailedDep.or(b.event.is("DependencyFailed")),
            ).implies(all(a.phase.eq(DAG_BLOCKED), a.action.eq(DA_CASCADE_FAIL))),
        ),
        factoryDagRule.stepLaw(
          "dag_dep_failed_skip_decrements_and_promotes: DependencyFailed with skip policy decrements pendingDeps and promotes to Ready when <= 1",
          (b, a) =>
            all(b.phase.eq(DAG_WAITING_DEPS), b.onFailure.is("skip")).implies(
              b.pendingDeps
                .gt(1)
                .implies(all(a.phase.eq(DAG_WAITING_DEPS), a.pendingDeps.eq(b.pendingDeps.minus(1)), a.action.eq(DA_NOOP)))
                .and(
                  b.pendingDeps
                    .atMost(1)
                    .implies(all(a.phase.eq(DAG_READY), a.pendingDeps.eq(0), a.action.eq(DA_PROMOTE_QUEUED))),
                ),
            ),
          onDag("DependencyFailed"),
        ),
        factoryDagRule.stepLaw(
          "dag_cancel_moves_waiting_to_cancelled: Cancel transitions WaitingDeps to Cancelled with Cancel action",
          (b, a) =>
            b.phase
              .eq(DAG_WAITING_DEPS)
              .implies(all(a.phase.eq(DAG_CANCELLED), a.pendingDeps.eq(b.pendingDeps), a.action.eq(DA_CANCEL))),
          onDag("Cancel"),
        ),
        factoryDagRule.stepLaw(
          "dag_terminal_final: once Ready, Blocked, or Cancelled, no event changes phase or pendingDeps",
          (b, a) =>
            b.phase
              .eq(DAG_READY)
              .or(b.phase.eq(DAG_BLOCKED), b.phase.eq(DAG_CANCELLED))
              .implies(all(a.phase.eq(b.phase), a.pendingDeps.eq(b.pendingDeps), a.action.eq(DA_NOOP))),
        ),
      ],
    },
    {
      id: "daemonFactoryCascadeRetryDecision",
      fun: cascadeRetry,
      decisions: [
        cascadeRetry.law(
          "cascade_retry_off_never_requeues: a retry without cascade never requeues any descendant",
          (e) => e.cascade.not(),
          (o) => o.action.eq(CR_SKIP),
        ),
        cascadeRetry.law(
          "cascade_retry_never_requeues_succeeded_or_active: Completed and still-active descendants are never requeued",
          (e) => e.childStatus.is("Completed").or(e.childStatus.is("Active")),
          (o) => o.action.eq(CR_SKIP),
        ),
        cascadeRetry.law(
          "cascade_retry_failed_dep_blocks: a descendant whose other dependency is still failed under fail or block policy is never requeued",
          (e) => all(e.hasFailedDep, e.onFailure.is("skip").not()),
          (o) => o.action.eq(CR_SKIP),
        ),
        cascadeRetry.law(
          "cascade_retry_requeues_queued_when_deps_done: a retriable descendant with no pending or blocking dependency is requeued as Queued",
          (e) =>
            all(e.cascade, e.childStatus.is("DeadLetter").or(e.childStatus.is("Cancelled")), e.hasFailedDep.not().or(e.onFailure.is("skip")), e.pendingDeps.eq(0)),
          (o) => o.action.eq(CR_REQUEUE_QUEUED),
        ),
        cascadeRetry.law(
          "cascade_retry_requeues_waiting_when_pending: a retriable descendant with pending dependencies and none blocking is requeued as WaitingDeps",
          (e) =>
            all(e.cascade, e.childStatus.is("DeadLetter").or(e.childStatus.is("Cancelled")), e.hasFailedDep.not().or(e.onFailure.is("skip")), e.pendingDeps.gt(0)),
          (o) => o.action.eq(CR_REQUEUE_WAITING),
        ),
        cascadeRetry.law(
          "cascade_retry_requeue_requires_all: any requeue implies cascade, a failed-by-dependency status, and no blocking failed dependency",
          () => [],
          (o, e) =>
            o.action
              .ne(CR_SKIP)
              .implies(
                all(
                  e.cascade,
                  e.childStatus.is("DeadLetter").or(e.childStatus.is("Cancelled")),
                  e.hasFailedDep.not().or(e.onFailure.is("skip")),
                ),
              ),
        ),
        cascadeRetry.law(
          "cascade_retry_queued_only_without_pending: RequeueQueued implies zero pending dependencies",
          () => [],
          (o, e) => o.action.eq(CR_REQUEUE_QUEUED).implies(e.pendingDeps.eq(0)),
        ),
      ],
    },
    {
      id: "daemonMergeAutoRebaseDecision",
      fun: mergeAutoRebase,
      decisions: [
        mergeAutoRebase.law(
          "rebase_already_ancestor_never_rebases: when the target tip is already an ancestor of the branch, no rebase is attempted",
          (e) => all(e.dryRun.not(), e.autoRebase, e.parentTrackedDirty.not(), e.targetIsAncestor),
          (o) => o.action.eq(AR_SKIP_ANCESTOR).and(o.attemptsRebase.not()),
        ),
        mergeAutoRebase.law(
          "rebase_ancestor_never_attempts: an ancestor target never attempts a rebase under any input",
          (e) => e.targetIsAncestor,
          (o) => o.attemptsRebase.not(),
        ),
        mergeAutoRebase.law(
          "rebase_ineligible_skips: dry-run, autoRebase off, or a dirty parent always skips without rebasing",
          (e) => e.dryRun.or(e.autoRebase.not(), e.parentTrackedDirty),
          (o) => o.action.eq(AR_SKIP_NOT_ELIGIBLE).and(o.attemptsRebase.not()),
        ),
        mergeAutoRebase.law(
          "rebase_foreign_branch_skips: a worktree not on its own branch is never rebased",
          (e) => all(e.dryRun.not(), e.autoRebase, e.parentTrackedDirty.not(), e.targetIsAncestor.not(), e.onOwnBranch.not()),
          (o) => o.action.eq(AR_SKIP_NOT_ELIGIBLE).and(o.attemptsRebase.not()),
        ),
        mergeAutoRebase.law(
          "rebase_success_reported: a clean rebase on an eligible diverged own branch reports RebaseSucceeded",
          (e) => all(e.dryRun.not(), e.autoRebase, e.parentTrackedDirty.not(), e.targetIsAncestor.not(), e.onOwnBranch, e.rebaseSucceeded),
          (o) => o.action.eq(AR_REBASE_SUCCEEDED),
        ),
        mergeAutoRebase.law(
          "rebase_conflict_aborts_and_parks: a conflicting rebase that aborts cleanly parks as diverged",
          (e) =>
            all(e.dryRun.not(), e.autoRebase, e.parentTrackedDirty.not(), e.targetIsAncestor.not(), e.onOwnBranch, e.rebaseSucceeded.not(), e.abortLeftMidRebase.not()),
          (o) => o.action.eq(AR_ABORTED_PARK_DIVERGED),
        ),
        mergeAutoRebase.law(
          "rebase_abort_failure_errors: a failed abort that leaves the worktree mid-rebase always surfaces as an error",
          (e) =>
            all(e.dryRun.not(), e.autoRebase, e.parentTrackedDirty.not(), e.targetIsAncestor.not(), e.onOwnBranch, e.rebaseSucceeded.not(), e.abortLeftMidRebase),
          (o) => o.action.eq(AR_ABORT_FAILED_ERROR),
        ),
        mergeAutoRebase.law(
          "rebase_success_requires_clean_rebase: RebaseSucceeded implies the rebase itself succeeded",
          () => [],
          (o, e) => o.action.eq(AR_REBASE_SUCCEEDED).implies(e.rebaseSucceeded),
        ),
        mergeAutoRebase.law(
          "rebase_attempt_requires_eligibility: any rebase attempt implies eligible, diverged, and on its own branch",
          () => [],
          (o, e) =>
            o.attemptsRebase.implies(
              all(e.dryRun.not(), e.autoRebase, e.parentTrackedDirty.not(), e.targetIsAncestor.not(), e.onOwnBranch),
            ),
        ),
      ],
    },
    {
      id: "daemonCircuitBreakerStep",
      rule: breakerRule,
      chart: breakerC,
      stepLaws: [
        breakerRule.stepLaw(
          "cb_open_denies_before_cooldown: a Trigger on an Open or HalfOpen breaker before cooldown keeps the phase and yields DenyOpen",
          (b, a) =>
            all(b.phase.ne(CBP_CLOSED), b.cooldownElapsed.not()).implies(
              all(a.phase.eq(b.phase), a.action.eq(CBS_DENY_OPEN), a.consecutiveFailures.eq(b.consecutiveFailures)),
            ),
          onBreaker("Trigger"),
        ),
        breakerRule.stepLaw(
          "cb_open_never_dispatches_before_cooldown: a Trigger before cooldown never yields Allow or AllowHalfOpenProbe from a non-closed breaker",
          (b, a) =>
            all(b.phase.ne(CBP_CLOSED), b.cooldownElapsed.not()).implies(
              a.action.ne(CBS_ALLOW).and(a.action.ne(CBS_ALLOW_HALF_OPEN_PROBE)),
            ),
          onBreaker("Trigger"),
        ),
        breakerRule.stepLaw(
          "cb_probe_after_cooldown: a healthy Trigger on an Open or HalfOpen breaker after cooldown moves to HalfOpen with AllowHalfOpenProbe",
          (b, a) =>
            all(b.phase.ne(CBP_CLOSED), b.cooldownElapsed, b.spendExceeded.not(), b.rateExceeded.not()).implies(
              all(a.phase.eq(CBP_HALF_OPEN), a.action.eq(CBS_ALLOW_HALF_OPEN_PROBE)),
            ),
          onBreaker("Trigger"),
        ),
        breakerRule.stepLaw(
          "cb_threshold_trips_closed_to_open: a Trigger on a Closed breaker within spend limit at or above a positive failure threshold opens with TripFailureLimit",
          (b, a) =>
            all(b.phase.eq(CBP_CLOSED), b.spendExceeded.not(), b.maxConsecutiveFailures.gt(0), b.consecutiveFailures.atLeast(b.maxConsecutiveFailures)).implies(
              all(a.phase.eq(CBP_OPEN), a.action.eq(CBS_TRIP_FAILURE_LIMIT)),
            ),
          onBreaker("Trigger"),
        ),
        breakerRule.stepLaw(
          "cb_closed_healthy_allows: a healthy Trigger on a Closed breaker stays Closed with Allow",
          (b, a) =>
            all(
              b.phase.eq(CBP_CLOSED),
              b.spendExceeded.not(),
              b.rateExceeded.not(),
              b.maxConsecutiveFailures.eq(0).or(b.consecutiveFailures.lt(b.maxConsecutiveFailures)),
            ).implies(all(a.phase.eq(CBP_CLOSED), a.action.eq(CBS_ALLOW))),
          onBreaker("Trigger"),
        ),
        breakerRule.stepLaw(
          "cb_failure_outcome_threshold_trips: a Failure outcome on a Closed breaker reaching a positive threshold within spend limit opens with TripFailureLimit",
          (b, a) =>
            all(b.phase.eq(CBP_CLOSED), b.spendExceeded.not(), b.maxConsecutiveFailures.gt(0), b.consecutiveFailures.plus(1).atLeast(b.maxConsecutiveFailures)).implies(
              all(a.phase.eq(CBP_OPEN), a.action.eq(CBS_TRIP_FAILURE_LIMIT), a.consecutiveFailures.eq(b.consecutiveFailures.plus(1))),
            ),
          onBreaker("Failure"),
        ),
        breakerRule.stepLaw(
          "cb_failure_below_threshold_keeps_phase: a Failure outcome below threshold within spend limit keeps a non-probing phase and counts the failure",
          (b, a) =>
            all(
              b.phase.ne(CBP_HALF_OPEN),
              b.spendExceeded.not(),
              b.maxConsecutiveFailures.eq(0).or(b.consecutiveFailures.plus(1).lt(b.maxConsecutiveFailures)),
            ).implies(all(a.phase.eq(b.phase), a.action.eq(CBS_NOOP), a.consecutiveFailures.eq(b.consecutiveFailures.plus(1)))),
          onBreaker("Failure"),
        ),
        breakerRule.stepLaw(
          "cb_half_open_success_closes: a Success outcome on a HalfOpen probe within spend limit closes the breaker and resets failures",
          (b, a) =>
            all(b.phase.eq(CBP_HALF_OPEN), b.spendExceeded.not()).implies(
              all(a.phase.eq(CBP_CLOSED), a.consecutiveFailures.eq(0), a.action.eq(CBS_CLOSE)),
            ),
          onBreaker("Success"),
        ),
        breakerRule.stepLaw(
          "cb_half_open_failure_reopens: a Failure outcome on a HalfOpen probe always reopens the breaker with a trip action",
          (b, a) =>
            b.phase.eq(CBP_HALF_OPEN).implies(
              all(a.phase.eq(CBP_OPEN), a.action.eq(CBS_TRIP_FAILURE_LIMIT).or(a.action.eq(CBS_TRIP_SPEND_LIMIT))),
            ),
          onBreaker("Failure"),
        ),
        breakerRule.stepLaw(
          "cb_spend_limit_trips_open: exceeded rolling spend opens the breaker with TripSpendLimit on Success, Failure, and any admission that is not denied by cooldown",
          (b, a) =>
            all(
              b.spendExceeded,
              b.event.is("Reset").not(),
              b.event.is("Trigger").not().or(b.phase.eq(CBP_CLOSED), b.cooldownElapsed),
            ).implies(all(a.phase.eq(CBP_OPEN), a.action.eq(CBS_TRIP_SPEND_LIMIT))),
        ),
        breakerRule.stepLaw(
          "cb_reset_closes: Reset closes the breaker from every phase and clears consecutive failures",
          (_b, a) => all(a.phase.eq(CBP_CLOSED), a.consecutiveFailures.eq(0), a.action.eq(CBS_CLOSE)),
          onBreaker("Reset"),
        ),
        breakerRule.stepLaw(
          "cb_trip_action_always_opens: every trip action leaves the breaker Open",
          (_b, a) =>
            a.action
              .eq(CBS_TRIP_FAILURE_LIMIT)
              .or(a.action.eq(CBS_TRIP_SPEND_LIMIT), a.action.eq(CBS_TRIP_RATE_LIMIT))
              .implies(a.phase.eq(CBP_OPEN)),
        ),
        breakerRule.stepLaw(
          "cb_closes_only_on_success_or_reset: a non-closed breaker becomes Closed only through a Success outcome or a Reset",
          (b, a) => b.phase.ne(CBP_CLOSED).and(a.phase.eq(CBP_CLOSED)).implies(b.event.is("Success").or(b.event.is("Reset"))),
        ),
        breakerRule.stepLaw(
          "cb_allow_requires_closed: Allow is only yielded by a Closed breaker that stays Closed",
          (b, a) => a.action.eq(CBS_ALLOW).implies(b.phase.eq(CBP_CLOSED).and(a.phase.eq(CBP_CLOSED))),
        ),
      ],
    },
    {
      id: "daemonRssBackpressureStep",
      fun: rssBackpressure,
      decisions: [
        rssBackpressure.law(
          "rss_disabled_when_unbounded: a zero maxBytes never engages backpressure",
          (e) => e.maxBytes.eq(0),
          (o) => o.nextActive.not(),
        ),
        rssBackpressure.law(
          "rss_engages_at_high_watermark: measured at or above a positive maxBytes always engages backpressure",
          (e) => all(e.maxBytes.gt(0), e.measured.atLeast(e.maxBytes)),
          (o) => o.nextActive,
        ),
        rssBackpressure.law(
          "rss_releases_at_low_watermark: an active backpressure with a valid band releases only when measured is at or below the low watermark",
          (e) => all(e.maxBytes.gt(0), e.lowBytes.lt(e.maxBytes), e.active, e.measured.atMost(e.lowBytes)),
          (o) => o.nextActive.not(),
        ),
        rssBackpressure.law(
          "rss_holds_active_inside_band: active backpressure stays active while measured is strictly between the watermarks",
          (e) => all(e.maxBytes.gt(0), e.lowBytes.lt(e.maxBytes), e.active, e.measured.gt(e.lowBytes), e.measured.lt(e.maxBytes)),
          (o) => o.nextActive,
        ),
        rssBackpressure.law(
          "rss_holds_inactive_inside_band: inactive backpressure stays inactive while measured is strictly below the high watermark",
          (e) => all(e.maxBytes.gt(0), e.lowBytes.lt(e.maxBytes), e.active.not(), e.measured.lt(e.maxBytes)),
          (o) => o.nextActive.not(),
        ),
        rssBackpressure.law(
          "rss_never_flaps_inside_band: inside the band the decision never changes the current state",
          (e) => all(e.maxBytes.gt(0), e.lowBytes.lt(e.maxBytes), e.measured.gt(e.lowBytes), e.measured.lt(e.maxBytes)),
          (o) => o.changed.not(),
        ),
        rssBackpressure.law(
          "rss_changed_reports_transition: changed is exactly nextActive differing from active",
          () => [],
          (o, e) => condEq(o.changed, condEq(o.nextActive, e.active).not()),
        ),
      ],
    },
    {
      id: "daemonFactoryHealerDecision",
      fun: factoryHealerDecision,
      decisions: [
        factoryHealerDecision.law(
          "healer_recursive_always_suppressed: healer-origin jobs never re-trigger healing or invoke an LLM",
          (e) => e.isHealerJob,
          (o) => o.action.eq(FHA_SUPPRESS_RECURSIVE).and(o.usesLlm.not()),
        ),
        factoryHealerDecision.law(
          "healer_open_breaker_defers: non-recursive triggers defer without LLM calls while a breaker is open",
          (e) => all(e.isHealerJob.not(), e.breakerOpen),
          (o) => o.action.eq(FHA_DEFER_BREAKER_OPEN).and(o.usesLlm.not()),
        ),
        factoryHealerDecision.law(
          "healer_dirty_and_transient_never_use_llm: dirty-parent and transient dead-letter triggers never dispatch LLM heals",
          (e) => e.trigger.is("DirtyParent").or(e.trigger.is("DeadLetterTransient")),
          (o) => o.usesLlm.not(),
        ),
        factoryHealerDecision.law(
          "healer_dirty_and_transient_retry_then_escalate: eligible dirty-parent and transient triggers retry deterministically up to cap then escalate",
          (e) => all(e.isHealerJob.not(), e.breakerOpen.not(), e.trigger.is("DirtyParent").or(e.trigger.is("DeadLetterTransient"))),
          (o, e) => when(e.deterministicAttempts.lt(e.maxDeterministicAttempts), o.action.eq(FHA_RETRY_DETERMINISTIC), o.action.eq(FHA_ESCALATE_DECISION)),
        ),
        factoryHealerDecision.law(
          "healer_diverged_deterministic_first: diverged branches try deterministic rebase before escalating or invoking LLM",
          (e) => all(e.isHealerJob.not(), e.breakerOpen.not(), e.trigger.is("Diverged"), e.deterministicAttempts.lt(e.maxDeterministicAttempts)),
          (o) => o.action.eq(FHA_RETRY_DETERMINISTIC).and(o.usesLlm.not()),
        ),
        factoryHealerDecision.law(
          "healer_llm_requires_guard_and_budget: EnqueueLlmHeal requires non-recursive job, closed breaker, allowLlmHeal, llmAttempts below max, and non-deterministic trigger",
          () => [],
          (o, e) =>
            o.action.eq(FHA_ENQUEUE_LLM_HEAL).implies(
              all(
                e.isHealerJob.not(),
                e.breakerOpen.not(),
                e.allowLlmHeal,
                e.llmAttempts.lt(e.maxLlmAttempts),
                e.trigger.is("DirtyParent").not(),
                e.trigger.is("DeadLetterTransient").not(),
              ),
            ),
        ),
        factoryHealerDecision.law(
          "healer_code_or_verify_or_exhausted_diverged_enqueues_or_escalates: conflicts, post-merge failures, code dead-letters, and exhausted diverged triggers enqueue bounded LLM repair only when allowed and budgeted, otherwise escalate",
          (e) =>
            all(
              e.isHealerJob.not(),
              e.breakerOpen.not(),
              e.trigger
                .is("Conflicts")
                .or(
                  e.trigger.is("PostMergeVerifyFailed"),
                  e.trigger.is("DeadLetterCode"),
                  e.trigger.is("Diverged").and(e.deterministicAttempts.atLeast(e.maxDeterministicAttempts)),
                ),
            ),
          (o, e) =>
            when(
              e.allowLlmHeal.and(e.llmAttempts.lt(e.maxLlmAttempts)),
              o.action.eq(FHA_ENQUEUE_LLM_HEAL).and(o.usesLlm),
              o.action.eq(FHA_ESCALATE_DECISION).and(o.usesLlm.not()),
            ),
        ),
        factoryHealerDecision.law(
          "healer_uses_llm_matches_action: usesLlm is true if and only if action is EnqueueLlmHeal",
          () => [],
          (o) => condEq(o.usesLlm, o.action.eq(FHA_ENQUEUE_LLM_HEAL)),
        ),
      ],
    },
  ];
};

export const DAEMON_BUGS: DaemonBug[] = [
  "always bypasses launchWrapper",
  "external runner ignored",
  "custom worker hijacked",
  "off mode ignored",
  "env override ignored",
  "non-durable runner admitted",
  "third-party extension ignored",
  "legacy recovery flag ignored",
  "autoStart false without live owner admitted",
  "auto refuses eligible",
  "auto refuses childSkills",
  "bridge ignores loadFailed",
  "bridge double-loads fabric",
  "bridge ignores durableExport",
  "bridge allows interactive custom TUI",
  "bridge blocks headless UI-only",
  "bridge ignores bridgeEnabled false",
  "bridge scopes provider-only per conversation",
  "bridge drops fallback flag",
  "out-of-range shard accepted",
  "spawns past maxShards",
  "ignores softLimit pressure",
  "ignores explicit shard",
  "zero maxShards accepted",
  "unauthenticated rpc allowed",
  "bad token accepted",
  "protocol mismatch accepted",
  "closing admits rpc",
  "writeDenied bypassed",
  "approve reopens denied",
  "approve reopens expired",
  "nested call parks",
  "tick closes while busy",
  "tick ignores idleExitMs zero",
  "tick closes before deadline",
  "connect reopens closing",
  "tick ignores factoryPins",
  "ui prompt parks headless",
  "ui prompt wrong client answers",
  "ui prompt wrong client cancels",
  "ui prompt disconnect hangs",
  "ui prompt answer reopens cancelled",
  "ui prompt timeout ignored",
  "job retry exceeds maxAttempts",
  "job cancel reopens completed",
  "job fail ignores deadletter",
  "job recover skips attempt increment",
  "job claim runs deadletter",
  "verify ignores maxFixRounds",
  "verify skips fix increment",
  "verify pass ignored",
  "verify abort reopens passed",
  "verify accepts tampered oracle",
  "merge ignores dirty parent",
  "merge ignores conflicts",
  "merge commits without autoCommit",
  "merge ignores failed post-merge verify",
  "breaker allows trigger over rolling spend limit",
  "breaker allows trigger while open before cooldown",
  "breaker ignores consecutive failure threshold",
  "breaker ignores rate limit",
  "dag promotes while deps remain",
  "dag failure wedges waiting",
  "dag skip ignores pending decrement",
  "dag cancel reopens ready",
  "dag blocks on skip policy",
  "cascade retry requeues completed child",
  "cascade retry ignores failed upstream dep",
  "cascade retry promotes with pending deps",
  "cascade retry ignores cascade flag",
  "rebase runs when already ancestor",
  "rebase ignores dryRun",
  "rebase conflict reports success",
  "rebase abort failure swallowed",
  "rebase rewrites foreign branch",
  "breaker step dispatches open before cooldown",
  "breaker step half-open success stays half-open",
  "breaker step half-open failure stays half-open",
  "breaker step threshold trip stays closed",
  "breaker step reset ignores open",
  "breaker step success closes over spend limit",
  "rss flaps inside band",
  "rss never releases",
  "rss ignores high watermark",
  "healer allows recursive heal",
  "healer ignores open breaker",
  "healer uses llm on dirty parent",
  "healer exceeds maxLlmAttempts",
  "healer ignores allowLlmHeal false",
];
