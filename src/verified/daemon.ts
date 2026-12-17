import { bit } from "./machine.js";
import {
  daemonApprovalStep as approvalMachine,
  daemonAuthGate as authMachine,
  daemonCircuitBreakerDecision as circuitBreakerMachine,
  daemonEligibility as eligibilityMachine,
  daemonExtensionBridge as extensionBridgeMachine,
  daemonFactoryCascadeRetryDecision as cascadeRetryMachine,
  daemonFactoryDagStep as factoryDagMachine,
  daemonFactoryHealerDecision as factoryHealerMachine,
  daemonFactoryJobStep as factoryJobMachine,
  daemonCircuitBreakerStep as circuitBreakerStepMachine,
  daemonIdleStep as idleMachine,
  daemonMergeAutoRebaseDecision as mergeAutoRebaseMachine,
  daemonMergeQueueDecision as mergeQueueMachine,
  daemonRssBackpressureStep as rssBackpressureMachine,
  daemonShardRouting as shardRoutingMachine,
  daemonUiPromptStep as uiPromptMachine,
  daemonVerifyGateStep as verifyGateMachine,
} from "./generated/daemon.js";

const VERIFIED_DAEMON_MODES = ["auto", "always", "off"] as const;
const VERIFIED_DAEMON_ENV_OVERRIDES = ["none", "auto", "always", "off"] as const;
const VERIFIED_EXTENSION_BRIDGE_DISPOSITIONS = [
  "NativeDurable",
  "BridgeProviderOnly",
  "BridgeScoped",
  "SkipUiOnly",
  "RequireIsolatedWorker",
] as const;
const VERIFIED_APPROVAL_PHASES = ["None", "Pending", "Approved", "Denied", "Expired"] as const;
const VERIFIED_APPROVAL_EVENTS = ["Request", "Approve", "Deny", "Expire"] as const;
const VERIFIED_APPROVAL_ACTIONS = ["Noop", "Park", "Allow", "Block"] as const;
const VERIFIED_IDLE_PHASES = ["Running", "IdleArmed", "Closing"] as const;
const VERIFIED_IDLE_EVENTS = ["ClientConnect", "ClientDisconnect", "RunStart", "RunEnd", "SetFactoryPins", "Tick", "Shutdown"] as const;
const VERIFIED_UI_PROMPT_PHASES = ["None", "Pending", "Resolved", "Cancelled"] as const;
const VERIFIED_UI_PROMPT_EVENTS = ["Request", "Answer", "Cancel", "ClientDisconnect", "Timeout"] as const;
const VERIFIED_UI_PROMPT_ACTIONS = ["Noop", "Dispatch", "Complete", "Abort"] as const;
const VERIFIED_FACTORY_JOB_PHASES = ["Queued", "Claimed", "Running", "Completed", "RetryWait", "DeadLetter", "Cancelled"] as const;
const VERIFIED_FACTORY_JOB_EVENTS = ["Claim", "Start", "Complete", "Fail", "RequeueDue", "Cancel", "Recover"] as const;
const VERIFIED_FACTORY_JOB_ACTIONS = ["Noop", "Dispatch", "RecordComplete", "ScheduleRetry", "DeadLetter", "Cancel"] as const;
const VERIFIED_VERIFY_GATE_PHASES = ["Idle", "Verifying", "Repairing", "Passed", "Failed"] as const;
const VERIFIED_VERIFY_GATE_EVENTS = ["Evaluate", "RepairDone", "Abort"] as const;
const VERIFIED_VERIFY_GATE_ACTIONS = ["Noop", "SettlePass", "DispatchFix", "SettleFail"] as const;
const VERIFIED_MERGE_QUEUE_ACTIONS = [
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
const VERIFIED_CIRCUIT_BREAKER_ACTIONS = [
  "Allow",
  "DenyOpen",
  "TripFailureLimit",
  "TripSpendLimit",
  "TripRateLimit",
  "AllowHalfOpenProbe",
] as const;
const VERIFIED_FACTORY_DAG_PHASES = ["WaitingDeps", "Ready", "Blocked", "Cancelled"] as const;
const VERIFIED_FACTORY_DAG_EVENTS = ["Evaluate", "DependencyCompleted", "DependencyFailed", "Cancel"] as const;
const VERIFIED_FACTORY_DAG_POLICIES = ["fail", "block", "skip"] as const;
const VERIFIED_FACTORY_DAG_ACTIONS = ["Noop", "PromoteQueued", "CascadeFail", "Cancel"] as const;
const VERIFIED_CASCADE_RETRY_CHILD_STATUSES = ["Completed", "Active", "DeadLetter", "Cancelled"] as const;
const VERIFIED_CASCADE_RETRY_ACTIONS = ["Skip", "RequeueQueued", "RequeueWaiting"] as const;
const VERIFIED_MERGE_AUTO_REBASE_ACTIONS = [
  "SkipAlreadyAncestor",
  "SkipNotEligible",
  "RebaseSucceeded",
  "RebaseAbortedParkDiverged",
  "AbortFailedError",
] as const;
const VERIFIED_BREAKER_PHASES = ["Closed", "HalfOpen", "Open"] as const;
const VERIFIED_BREAKER_EVENTS = ["Trigger", "Success", "Failure", "Reset"] as const;
const VERIFIED_BREAKER_STEP_ACTIONS = [
  "Noop",
  "Allow",
  "DenyOpen",
  "TripFailureLimit",
  "TripSpendLimit",
  "TripRateLimit",
  "AllowHalfOpenProbe",
  "Close",
] as const;
const VERIFIED_FACTORY_HEALER_TRIGGERS = [
  "DirtyParent",
  "Diverged",
  "Conflicts",
  "PostMergeVerifyFailed",
  "DeadLetterTransient",
  "DeadLetterCode",
] as const;
const VERIFIED_FACTORY_HEALER_ACTIONS = [
  "RetryDeterministic",
  "EnqueueLlmHeal",
  "EscalateDecision",
  "DeferBreakerOpen",
  "SuppressRecursive",
] as const;

type VerifiedDaemonMode = (typeof VERIFIED_DAEMON_MODES)[number];
export type VerifiedDaemonEnvOverride = (typeof VERIFIED_DAEMON_ENV_OVERRIDES)[number];
export type VerifiedExtensionBridgeDisposition = (typeof VERIFIED_EXTENSION_BRIDGE_DISPOSITIONS)[number];
export type VerifiedApprovalPhase = (typeof VERIFIED_APPROVAL_PHASES)[number];
type VerifiedApprovalAction = (typeof VERIFIED_APPROVAL_ACTIONS)[number];
type VerifiedIdlePhase = (typeof VERIFIED_IDLE_PHASES)[number];
export type VerifiedUiPromptPhase = (typeof VERIFIED_UI_PROMPT_PHASES)[number];
type VerifiedUiPromptAction = (typeof VERIFIED_UI_PROMPT_ACTIONS)[number];
type VerifiedFactoryJobPhase = (typeof VERIFIED_FACTORY_JOB_PHASES)[number];
type VerifiedFactoryJobAction = (typeof VERIFIED_FACTORY_JOB_ACTIONS)[number];
export type VerifiedVerifyGatePhase = (typeof VERIFIED_VERIFY_GATE_PHASES)[number];
type VerifiedVerifyGateAction = (typeof VERIFIED_VERIFY_GATE_ACTIONS)[number];
type VerifiedMergeQueueAction = (typeof VERIFIED_MERGE_QUEUE_ACTIONS)[number];
type VerifiedCircuitBreakerAction = (typeof VERIFIED_CIRCUIT_BREAKER_ACTIONS)[number];
type VerifiedFactoryDagPhase = (typeof VERIFIED_FACTORY_DAG_PHASES)[number];
type VerifiedFactoryDagEvent = (typeof VERIFIED_FACTORY_DAG_EVENTS)[number];
type VerifiedFactoryDagPolicy = (typeof VERIFIED_FACTORY_DAG_POLICIES)[number];
type VerifiedFactoryDagAction = (typeof VERIFIED_FACTORY_DAG_ACTIONS)[number];
type VerifiedCascadeRetryChildStatus = (typeof VERIFIED_CASCADE_RETRY_CHILD_STATUSES)[number];
type VerifiedCascadeRetryAction = (typeof VERIFIED_CASCADE_RETRY_ACTIONS)[number];
type VerifiedMergeAutoRebaseAction = (typeof VERIFIED_MERGE_AUTO_REBASE_ACTIONS)[number];
type VerifiedBreakerPhase = (typeof VERIFIED_BREAKER_PHASES)[number];
type VerifiedBreakerStepAction = (typeof VERIFIED_BREAKER_STEP_ACTIONS)[number];
export type VerifiedFactoryHealerTrigger = (typeof VERIFIED_FACTORY_HEALER_TRIGGERS)[number];
type VerifiedFactoryHealerAction = (typeof VERIFIED_FACTORY_HEALER_ACTIONS)[number];

const indexOf = <T extends string>(values: readonly T[], value: T, label: string): number => {
  const idx = values.indexOf(value);
  if (idx < 0) throw new Error(`Invalid verified ${label}: ${value}`);
  return idx;
};

const nameOf = <T extends string>(values: readonly T[], idx: number | undefined, label: string): T => {
  const value = idx === undefined ? undefined : values[idx];
  if (value === undefined) throw new Error(`Invalid verified ${label} index: ${idx}`);
  return value;
};

const safeNat = (value: number, label: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Verified daemon ${label} must be a non-negative safe integer`);
  }
  return value;
};

const flag = (value: number | undefined, label: string): boolean => {
  if (value !== 0 && value !== 1) throw new Error(`Invalid verified daemon ${label} flag`);
  return value === 1;
};

export interface VerifiedDaemonEligibilityInput {
  configuredMode: VerifiedDaemonMode;
  envOverride: VerifiedDaemonEnvOverride;
  runnerIsDurable: boolean;
  transportEligible: boolean;
  hasLaunchWrapper: boolean;
  hasCustomWorkerPath: boolean;
  hasExternalRunner: boolean;
  durableWorkerRecovery: boolean;
  durableWorkerSession: boolean;
  hasChildSkills: boolean;
  hasSessionPins: boolean;
  extensionsEnabled: boolean;
  hasThirdPartyExtensions: boolean;
  autoStart: boolean;
  liveOwnerPresent: boolean;
}

export interface VerifiedDaemonEligibilityDecision {
  effectiveMode: VerifiedDaemonMode;
  useSharedDaemon: boolean;
}

/** Authoritative compiled Tier-1 vs Tier-2 shared daemon eligibility decision. */
export function decideSharedDaemonEligibility(
  input: VerifiedDaemonEligibilityInput,
): VerifiedDaemonEligibilityDecision {
  const out = eligibilityMachine.step({}, eligibilityMachine.init({}), {
    configuredMode: indexOf(VERIFIED_DAEMON_MODES, input.configuredMode, "daemon mode"),
    envOverride: indexOf(VERIFIED_DAEMON_ENV_OVERRIDES, input.envOverride, "daemon env override"),
    runnerIsDurable: bit(input.runnerIsDurable),
    transportEligible: bit(input.transportEligible),
    hasLaunchWrapper: bit(input.hasLaunchWrapper),
    hasCustomWorkerPath: bit(input.hasCustomWorkerPath),
    hasExternalRunner: bit(input.hasExternalRunner),
    durableWorkerRecovery: bit(input.durableWorkerRecovery),
    durableWorkerSession: bit(input.durableWorkerSession),
    hasChildSkills: bit(input.hasChildSkills),
    hasSessionPins: bit(input.hasSessionPins),
    extensionsEnabled: bit(input.extensionsEnabled),
    hasThirdPartyExtensions: bit(input.hasThirdPartyExtensions),
    autoStart: bit(input.autoStart),
    liveOwnerPresent: bit(input.liveOwnerPresent),
  }).scalars;
  return {
    effectiveMode: nameOf(VERIFIED_DAEMON_MODES, out["out.effectiveMode"], "daemon mode"),
    useSharedDaemon: flag(out["out.useSharedDaemon"], "useSharedDaemon"),
  };
}

export interface VerifiedExtensionBridgeInput {
  isFabric: boolean;
  hasDurableExport: boolean;
  loadFailed: boolean;
  bridgeEnabled: boolean;
  isInteractive: boolean;
  registersProvider: boolean;
  hasRuntimeHooks: boolean;
  hasCustomTools: boolean;
  hasCustomTuiRenderer: boolean;
}

export interface VerifiedExtensionBridgeDecision {
  disposition: VerifiedExtensionBridgeDisposition;
  requiresFallback: boolean;
}

/** Authoritative compiled per-extension bridge disposition decision. */
export function decideDaemonExtensionBridge(
  input: VerifiedExtensionBridgeInput,
): VerifiedExtensionBridgeDecision {
  const out = extensionBridgeMachine.step({}, extensionBridgeMachine.init({}), {
    isFabric: bit(input.isFabric),
    hasDurableExport: bit(input.hasDurableExport),
    loadFailed: bit(input.loadFailed),
    bridgeEnabled: bit(input.bridgeEnabled),
    isInteractive: bit(input.isInteractive),
    registersProvider: bit(input.registersProvider),
    hasRuntimeHooks: bit(input.hasRuntimeHooks),
    hasCustomTools: bit(input.hasCustomTools),
    hasCustomTuiRenderer: bit(input.hasCustomTuiRenderer),
  }).scalars;
  return {
    disposition: nameOf(
      VERIFIED_EXTENSION_BRIDGE_DISPOSITIONS,
      out["out.disposition"],
      "extension bridge disposition",
    ),
    requiresFallback: flag(out["out.requiresFallback"], "requiresFallback"),
  };
}

export interface VerifiedShardRouteInput {
  maxShards: number;
  openShards: number;
  softLimit: number;
  requestedShard?: number | undefined;
  leastLoadedShard: number;
  leastLoadedCount: number;
}

export interface VerifiedShardRouteDecision {
  valid: boolean;
  selectedShard: number;
  openNewShard: boolean;
}

/** Authoritative compiled shard selection and maxShards bounds decision. */
export function decideDaemonShardRoute(input: VerifiedShardRouteInput): VerifiedShardRouteDecision {
  const hasRequest = input.requestedShard !== undefined;
  const safeMaxShards = Number.isSafeInteger(input.maxShards) && input.maxShards >= 0 ? input.maxShards : 0;
  const requestedValid = hasRequest && Number.isSafeInteger(input.requestedShard) && input.requestedShard! >= 0;
  // Invalid negative/NaN explicit requests fail closed as out-of-range (>= maxShards).
  const encodedRequested = !hasRequest ? 0 : requestedValid ? input.requestedShard! : Math.max(1, safeMaxShards);
  const out = shardRoutingMachine.step({}, shardRoutingMachine.init({}), {
    maxShards: safeMaxShards,
    openShards: Number.isSafeInteger(input.openShards) && input.openShards >= 0 ? input.openShards : 0,
    softLimit: Number.isSafeInteger(input.softLimit) && input.softLimit >= 0 ? input.softLimit : 0,
    requestedValid: bit(hasRequest),
    requestedShard: encodedRequested,
    leastLoadedShard: Number.isSafeInteger(input.leastLoadedShard) && input.leastLoadedShard >= 0 ? input.leastLoadedShard : 0,
    leastLoadedCount: Number.isSafeInteger(input.leastLoadedCount) && input.leastLoadedCount >= 0 ? input.leastLoadedCount : 0,
  }).scalars;
  return {
    valid: flag(out["out.valid"], "shard valid"),
    selectedShard: out["out.selectedShard"]!,
    openNewShard: flag(out["out.openNewShard"], "openNewShard"),
  };
}

export interface VerifiedDaemonAuthInput {
  authenticated: boolean;
  isHello: boolean;
  protocolMatches: boolean;
  tokenMatches: boolean;
  closing: boolean;
}

export interface VerifiedDaemonAuthDecision {
  allowed: boolean;
  nextAuthenticated: boolean;
  closeConnection: boolean;
}

/** Authoritative compiled IPC handshake & auth gate decision. */
export function decideDaemonAuth(input: VerifiedDaemonAuthInput): VerifiedDaemonAuthDecision {
  const out = authMachine.step({}, authMachine.init({}), {
    authenticated: bit(input.authenticated),
    isHello: bit(input.isHello),
    protocolMatches: bit(input.protocolMatches),
    tokenMatches: bit(input.tokenMatches),
    closing: bit(input.closing),
  }).scalars;
  return {
    allowed: flag(out["out.allowed"], "allowed"),
    nextAuthenticated: flag(out["out.nextAuthenticated"], "nextAuthenticated"),
    closeConnection: flag(out["out.closeConnection"], "closeConnection"),
  };
}

export type VerifiedApprovalEvent =
  | { type: "Request"; writeDenied: boolean; requiresApproval: boolean; isNested: boolean }
  | { type: "Approve" | "Deny" | "Expire" };

export interface VerifiedApprovalOutcome {
  phase: VerifiedApprovalPhase;
  action: VerifiedApprovalAction;
}

/** Authoritative compiled durable tool approval statechart step. */
export function stepDaemonApproval(
  phase: VerifiedApprovalPhase,
  event: VerifiedApprovalEvent,
): VerifiedApprovalOutcome {
  const state = {
    scalars: {
      phase: indexOf(VERIFIED_APPROVAL_PHASES, phase, "approval phase"),
      action: 0,
    },
    maps: {},
  };
  const next = approvalMachine.step({}, state, {
    event: indexOf(VERIFIED_APPROVAL_EVENTS, event.type, "approval event"),
    writeDenied: bit(event.type === "Request" && event.writeDenied),
    requiresApproval: bit(event.type === "Request" && event.requiresApproval),
    isNested: bit(event.type === "Request" && event.isNested),
  }).scalars;
  return {
    phase: nameOf(VERIFIED_APPROVAL_PHASES, next.phase, "approval phase"),
    action: nameOf(VERIFIED_APPROVAL_ACTIONS, next.action, "approval action"),
  };
}

export interface VerifiedIdleState {
  phase: VerifiedIdlePhase;
  clients: number;
  activeRuns: number;
  factoryPins: number;
  idleSince: number;
}

export type VerifiedIdleEvent =
  | { type: "ClientConnect" | "ClientDisconnect" | "RunStart" | "RunEnd" | "Shutdown" }
  | { type: "SetFactoryPins"; pins: number }
  | { type: "Tick"; now: number };

export interface VerifiedIdleOutcome {
  next: VerifiedIdleState;
  shouldClose: boolean;
}

/** Authoritative compiled coordinator idle-exit lifecycle statechart step. */
export function stepDaemonIdle(
  idleExitMs: number,
  state: VerifiedIdleState,
  event: VerifiedIdleEvent,
): VerifiedIdleOutcome {
  const params = { idleExitMs: safeNat(idleExitMs, "idleExitMs") };
  const encoded = {
    scalars: {
      phase: indexOf(VERIFIED_IDLE_PHASES, state.phase, "idle phase"),
      clients: safeNat(state.clients, "clients"),
      activeRuns: safeNat(state.activeRuns, "activeRuns"),
      factoryPins: safeNat(state.factoryPins, "factoryPins"),
      idleSince: safeNat(state.idleSince, "idleSince"),
      shouldClose: 0,
    },
    maps: {},
  };
  const out = idleMachine.step(params, encoded, {
    event: indexOf(VERIFIED_IDLE_EVENTS, event.type, "idle event"),
    now: event.type === "Tick" ? safeNat(event.now, "now") : 0,
    pins: event.type === "SetFactoryPins" ? safeNat(event.pins, "pins") : 0,
  }).scalars;
  return {
    next: {
      phase: nameOf(VERIFIED_IDLE_PHASES, out.phase, "idle phase"),
      clients: out.clients!,
      activeRuns: out.activeRuns!,
      factoryPins: out.factoryPins!,
      idleSince: out.idleSince!,
    },
    shouldClose: flag(out.shouldClose, "shouldClose"),
  };
}

export type VerifiedUiPromptEvent =
  | { type: "Request"; hasInteractiveClient: boolean }
  | { type: "Answer" | "Cancel" | "ClientDisconnect"; clientMatches: boolean }
  | { type: "Timeout" };

export interface VerifiedUiPromptOutcome {
  phase: VerifiedUiPromptPhase;
  action: VerifiedUiPromptAction;
}

/** Authoritative compiled daemon <-> interactive TUI UI prompt lifecycle statechart step. */
export function stepDaemonUiPrompt(
  phase: VerifiedUiPromptPhase,
  event: VerifiedUiPromptEvent,
): VerifiedUiPromptOutcome {
  const state = {
    scalars: {
      phase: indexOf(VERIFIED_UI_PROMPT_PHASES, phase, "ui prompt phase"),
      action: 0,
    },
    maps: {},
  };
  const next = uiPromptMachine.step({}, state, {
    event: indexOf(VERIFIED_UI_PROMPT_EVENTS, event.type, "ui prompt event"),
    hasInteractiveClient: bit(event.type === "Request" && event.hasInteractiveClient),
    clientMatches: bit((event.type === "Answer" || event.type === "Cancel" || event.type === "ClientDisconnect") && event.clientMatches),
  }).scalars;
  return {
    phase: nameOf(VERIFIED_UI_PROMPT_PHASES, next.phase, "ui prompt phase"),
    action: nameOf(VERIFIED_UI_PROMPT_ACTIONS, next.action, "ui prompt action"),
  };
}

export interface VerifiedFactoryJobState {
  phase: "Queued" | "Claimed" | "Running" | "Completed" | "RetryWait" | "DeadLetter" | "Cancelled";
  attempts: number;
}

export type VerifiedFactoryJobEvent = {
  type: "Claim" | "Start" | "Complete" | "Fail" | "RequeueDue" | "Cancel" | "Recover";
};

export interface VerifiedFactoryJobOutcome {
  next: VerifiedFactoryJobState;
  action: "Noop" | "Dispatch" | "RecordComplete" | "ScheduleRetry" | "DeadLetter" | "Cancel";
}

/** Authoritative compiled durable daemon factory job lifecycle statechart step. */
export function stepDaemonFactoryJob(
  maxAttempts: number,
  state: VerifiedFactoryJobState,
  event: VerifiedFactoryJobEvent,
): VerifiedFactoryJobOutcome {
  const params = { maxAttempts: safeNat(maxAttempts, "maxAttempts") };
  const encoded = {
    scalars: {
      phase: indexOf(VERIFIED_FACTORY_JOB_PHASES, state.phase, "factory job phase"),
      attempts: safeNat(state.attempts, "attempts"),
      action: 0,
    },
    maps: {},
  };
  const out = factoryJobMachine.step(params, encoded, {
    event: indexOf(VERIFIED_FACTORY_JOB_EVENTS, event.type, "factory job event"),
  }).scalars;
  return {
    next: {
      phase: nameOf(VERIFIED_FACTORY_JOB_PHASES, out.phase, "factory job phase"),
      attempts: out.attempts!,
    },
    action: nameOf(VERIFIED_FACTORY_JOB_ACTIONS, out.action, "factory job action"),
  };
}

export interface VerifiedVerifyGateState {
  phase: VerifiedVerifyGatePhase;
  fixRounds: number;
}

export type VerifiedVerifyGateEvent =
  | { type: "Evaluate"; hasVerify: boolean; passed: boolean; oracleTampered?: boolean }
  | { type: "RepairDone" | "Abort" };

export interface VerifiedVerifyGateOutcome {
  next: VerifiedVerifyGateState;
  action: VerifiedVerifyGateAction;
}

/** Authoritative compiled bounded coding verify-and-fix gate statechart step. */
export function stepDaemonVerifyGate(
  maxFixRounds: number,
  state: VerifiedVerifyGateState,
  event: VerifiedVerifyGateEvent,
): VerifiedVerifyGateOutcome {
  const params = { maxFixRounds: safeNat(maxFixRounds, "maxFixRounds") };
  const encoded = {
    scalars: {
      phase: indexOf(VERIFIED_VERIFY_GATE_PHASES, state.phase, "verify gate phase"),
      fixRounds: safeNat(state.fixRounds, "fixRounds"),
      action: 0,
    },
    maps: {},
  };
  const out = verifyGateMachine.step(params, encoded, {
    event: indexOf(VERIFIED_VERIFY_GATE_EVENTS, event.type, "verify gate event"),
    hasVerify: bit(event.type === "Evaluate" && event.hasVerify),
    passed: bit(event.type === "Evaluate" && event.passed),
    oracleTampered: bit(event.type === "Evaluate" && Boolean(event.oracleTampered)),
  }).scalars;
  return {
    next: {
      phase: nameOf(VERIFIED_VERIFY_GATE_PHASES, out.phase, "verify gate phase"),
      fixRounds: out.fixRounds!,
    },
    action: nameOf(VERIFIED_VERIFY_GATE_ACTIONS, out.action, "verify gate action"),
  };
}

export interface VerifiedMergeQueueInput {
  hasLease: boolean;
  worktreeDirty: boolean;
  autoCommit: boolean;
  parentTrackedDirty: boolean;
  dryRun: boolean;
  hasConflicts: boolean;
  ffOnlyDiverged: boolean;
  requiresPostMergeVerify?: boolean;
  postMergeVerifyPassed?: boolean;
}

export interface VerifiedMergeQueueDecision {
  action: VerifiedMergeQueueAction;
}

/** Authoritative compiled serialized worktree merge queue admission decision. */
export function decideDaemonMergeQueue(input: VerifiedMergeQueueInput): VerifiedMergeQueueDecision {
  const out = mergeQueueMachine.step({}, mergeQueueMachine.init({}), {
    hasLease: bit(input.hasLease),
    worktreeDirty: bit(input.worktreeDirty),
    autoCommit: bit(input.autoCommit),
    parentTrackedDirty: bit(input.parentTrackedDirty),
    dryRun: bit(input.dryRun),
    hasConflicts: bit(input.hasConflicts),
    ffOnlyDiverged: bit(input.ffOnlyDiverged),
    requiresPostMergeVerify: bit(Boolean(input.requiresPostMergeVerify)),
    postMergeVerifyPassed: bit(Boolean(input.postMergeVerifyPassed)),
  }).scalars;
  return {
    action: nameOf(VERIFIED_MERGE_QUEUE_ACTIONS, out["out.action"], "merge queue action"),
  };
}

interface VerifiedCircuitBreakerInput {
  isOpen: boolean;
  cooldownElapsed: boolean;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  windowSpendExceeded: boolean;
  windowTriggers: number;
  maxTriggersPerWindow: number;
}

interface VerifiedCircuitBreakerDecision {
  action: VerifiedCircuitBreakerAction;
}

/** Authoritative compiled factory circuit breaker admission decision. */
export function decideDaemonCircuitBreaker(
  input: VerifiedCircuitBreakerInput,
): VerifiedCircuitBreakerDecision {
  const out = circuitBreakerMachine.step({}, circuitBreakerMachine.init({}), {
    isOpen: bit(input.isOpen),
    cooldownElapsed: bit(input.cooldownElapsed),
    consecutiveFailures: safeNat(input.consecutiveFailures, "consecutiveFailures"),
    maxConsecutiveFailures: safeNat(input.maxConsecutiveFailures, "maxConsecutiveFailures"),
    windowSpendExceeded: bit(input.windowSpendExceeded),
    windowTriggers: safeNat(input.windowTriggers, "windowTriggers"),
    maxTriggersPerWindow: safeNat(input.maxTriggersPerWindow, "maxTriggersPerWindow"),
  }).scalars;
  return {
    action: nameOf(
      VERIFIED_CIRCUIT_BREAKER_ACTIONS,
      out["out.action"],
      "circuit breaker action",
    ),
  };
}

export interface VerifiedFactoryDagInput {
  phase: VerifiedFactoryDagPhase;
  pendingDeps: number;
  event: VerifiedFactoryDagEvent;
  onFailure?: VerifiedFactoryDagPolicy;
  hasFailedDep?: boolean;
}

export interface VerifiedFactoryDagDecision {
  phase: VerifiedFactoryDagPhase;
  pendingDeps: number;
  action: VerifiedFactoryDagAction;
}

/** Authoritative compiled factory job dependency DAG resolution step. */
export function decideDaemonFactoryDag(input: VerifiedFactoryDagInput): VerifiedFactoryDagDecision {
  const state = {
    scalars: {
      phase: indexOf(VERIFIED_FACTORY_DAG_PHASES, input.phase, "factory dag phase"),
      pendingDeps: safeNat(input.pendingDeps, "pendingDeps"),
      action: 0,
    },
    maps: {},
  };
  const out = factoryDagMachine.step({}, state, {
    event: indexOf(VERIFIED_FACTORY_DAG_EVENTS, input.event, "factory dag event"),
    onFailure: indexOf(VERIFIED_FACTORY_DAG_POLICIES, input.onFailure ?? "fail", "factory dag policy"),
    hasFailedDep: bit(Boolean(input.hasFailedDep)),
  }).scalars;
  return {
    phase: nameOf(VERIFIED_FACTORY_DAG_PHASES, out.phase, "factory dag phase"),
    pendingDeps: out.pendingDeps!,
    action: nameOf(VERIFIED_FACTORY_DAG_ACTIONS, out.action, "factory dag action"),
  };
}

export interface VerifiedCascadeRetryInput {
  /** True when the retry was requested with `cascade: true`. */
  cascade: boolean;
  /** Descendant status: Completed, still-active, or failed/blocked by dependency (DeadLetter/Cancelled). */
  childStatus: VerifiedCascadeRetryChildStatus;
  /** Number of the descendant's dependencies that are neither completed nor failed. */
  pendingDeps: number;
  /** True when one of the descendant's dependencies is still failed, cancelled, or missing. */
  hasFailedDep: boolean;
  onFailure?: VerifiedFactoryDagPolicy;
}

export interface VerifiedCascadeRetryDecision {
  action: VerifiedCascadeRetryAction;
  requeue: boolean;
}

/** Authoritative compiled decision for which dependents a cascading factory retry re-queues. */
export function decideDaemonFactoryCascadeRetry(input: VerifiedCascadeRetryInput): VerifiedCascadeRetryDecision {
  const out = cascadeRetryMachine.step({}, cascadeRetryMachine.init({}), {
    cascade: bit(input.cascade),
    childStatus: indexOf(VERIFIED_CASCADE_RETRY_CHILD_STATUSES, input.childStatus, "cascade retry child status"),
    pendingDeps: safeNat(input.pendingDeps, "pendingDeps"),
    hasFailedDep: bit(input.hasFailedDep),
    onFailure: indexOf(VERIFIED_FACTORY_DAG_POLICIES, input.onFailure ?? "fail", "factory dag policy"),
  }).scalars;
  const action = nameOf(VERIFIED_CASCADE_RETRY_ACTIONS, out["out.action"], "cascade retry action");
  return { action, requeue: action !== "Skip" };
}

export interface VerifiedMergeAutoRebaseInput {
  dryRun: boolean;
  autoRebase: boolean;
  parentTrackedDirty: boolean;
  /** True when the target tip is already an ancestor of the lease branch. */
  targetIsAncestor: boolean;
  /** True when the worktree has its own lease branch checked out. */
  onOwnBranch: boolean;
  /** Outcome of `git rebase` when attempted; ignored otherwise. */
  rebaseSucceeded?: boolean;
  /** True when `git rebase --abort` left the worktree mid-rebase; ignored unless a rebase failed. */
  abortLeftMidRebase?: boolean;
}

export interface VerifiedMergeAutoRebaseDecision {
  action: VerifiedMergeAutoRebaseAction;
  attemptsRebase: boolean;
}

/** Authoritative compiled auto-rebase pre-step decision that precedes the merge queue decision. */
export function decideDaemonMergeAutoRebase(input: VerifiedMergeAutoRebaseInput): VerifiedMergeAutoRebaseDecision {
  const out = mergeAutoRebaseMachine.step({}, mergeAutoRebaseMachine.init({}), {
    dryRun: bit(input.dryRun),
    autoRebase: bit(input.autoRebase),
    parentTrackedDirty: bit(input.parentTrackedDirty),
    targetIsAncestor: bit(input.targetIsAncestor),
    onOwnBranch: bit(input.onOwnBranch),
    rebaseSucceeded: bit(Boolean(input.rebaseSucceeded)),
    abortLeftMidRebase: bit(Boolean(input.abortLeftMidRebase)),
  }).scalars;
  return {
    action: nameOf(VERIFIED_MERGE_AUTO_REBASE_ACTIONS, out["out.action"], "merge auto rebase action"),
    attemptsRebase: flag(out["out.attemptsRebase"], "attemptsRebase"),
  };
}

export interface VerifiedBreakerState {
  phase: VerifiedBreakerPhase;
  consecutiveFailures: number;
}

export type VerifiedBreakerEvent =
  | { type: "Trigger"; cooldownElapsed: boolean; windowSpendExceeded: boolean; rateLimitReached: boolean }
  | { type: "Success" | "Failure"; windowSpendExceeded: boolean }
  | { type: "Reset" };

export interface VerifiedBreakerOutcome {
  next: VerifiedBreakerState;
  action: VerifiedBreakerStepAction;
  /** True when the triggering admission may dispatch a job (Allow or AllowHalfOpenProbe). */
  dispatches: boolean;
}

/** Authoritative compiled Closed/HalfOpen/Open factory circuit breaker statechart step. */
export function stepDaemonCircuitBreaker(
  maxConsecutiveFailures: number,
  state: VerifiedBreakerState,
  event: VerifiedBreakerEvent,
): VerifiedBreakerOutcome {
  const params = { maxConsecutiveFailures: safeNat(maxConsecutiveFailures, "maxConsecutiveFailures") };
  const encoded = {
    scalars: {
      phase: indexOf(VERIFIED_BREAKER_PHASES, state.phase, "breaker phase"),
      consecutiveFailures: safeNat(state.consecutiveFailures, "consecutiveFailures"),
      action: 0,
    },
    maps: {},
  };
  const out = circuitBreakerStepMachine.step(params, encoded, {
    event: indexOf(VERIFIED_BREAKER_EVENTS, event.type, "breaker event"),
    cooldownElapsed: bit(event.type === "Trigger" && event.cooldownElapsed),
    spendExceeded: bit(event.type !== "Reset" && event.windowSpendExceeded),
    rateExceeded: bit(event.type === "Trigger" && event.rateLimitReached),
  }).scalars;
  const action = nameOf(VERIFIED_BREAKER_STEP_ACTIONS, out.action, "breaker action");
  return {
    next: {
      phase: nameOf(VERIFIED_BREAKER_PHASES, out.phase, "breaker phase"),
      consecutiveFailures: out.consecutiveFailures!,
    },
    action,
    dispatches: action === "Allow" || action === "AllowHalfOpenProbe",
  };
}

export interface VerifiedRssBackpressureInput {
  /** Whether backpressure is currently engaged. */
  active: boolean;
  /** Measured resident set size in bytes. */
  measuredBytes: number;
  /** High watermark: backpressure engages at or above this. Zero disables backpressure. */
  maxBytes: number;
  /** Low watermark: backpressure releases at or below this. Defaults to 80% of `maxBytes`. */
  lowBytes?: number;
}

export interface VerifiedRssBackpressureOutcome {
  active: boolean;
  changed: boolean;
}

/** Default release watermark: 80% of the high watermark, always strictly below it when positive. */
export const defaultRssLowWatermark = (maxBytes: number): number =>
  maxBytes > 0 ? Math.min(Math.floor(maxBytes * 0.8), maxBytes - 1) : 0;

/** Authoritative compiled RSS backpressure hysteresis step (engage at high, release at low). */
export function stepDaemonRssBackpressure(input: VerifiedRssBackpressureInput): VerifiedRssBackpressureOutcome {
  const maxBytes = safeNat(input.maxBytes, "maxBytes");
  const out = rssBackpressureMachine.step({}, rssBackpressureMachine.init({}), {
    active: bit(input.active),
    measured: safeNat(input.measuredBytes, "measuredBytes"),
    maxBytes,
    lowBytes: safeNat(input.lowBytes ?? defaultRssLowWatermark(maxBytes), "lowBytes"),
  }).scalars;
  return {
    active: flag(out["out.nextActive"], "nextActive"),
    changed: flag(out["out.changed"], "changed"),
  };
}

export interface VerifiedFactoryHealerInput {
  trigger: VerifiedFactoryHealerTrigger;
  isHealerJob: boolean;
  deterministicAttempts: number;
  maxDeterministicAttempts: number;
  llmAttempts: number;
  maxLlmAttempts: number;
  breakerOpen: boolean;
  allowLlmHeal: boolean;
}

export interface VerifiedFactoryHealerDecision {
  action: VerifiedFactoryHealerAction;
  usesLlm: boolean;
}

/** Authoritative compiled bounded factory self-healing dispatch & escalation policy. */
export function decideDaemonFactoryHealer(input: VerifiedFactoryHealerInput): VerifiedFactoryHealerDecision {
  const out = factoryHealerMachine.step({}, factoryHealerMachine.init({}), {
    trigger: indexOf(VERIFIED_FACTORY_HEALER_TRIGGERS, input.trigger, "factory healer trigger"),
    isHealerJob: bit(input.isHealerJob),
    deterministicAttempts: safeNat(input.deterministicAttempts, "deterministicAttempts"),
    maxDeterministicAttempts: safeNat(input.maxDeterministicAttempts, "maxDeterministicAttempts"),
    llmAttempts: safeNat(input.llmAttempts, "llmAttempts"),
    maxLlmAttempts: safeNat(input.maxLlmAttempts, "maxLlmAttempts"),
    breakerOpen: bit(input.breakerOpen),
    allowLlmHeal: bit(input.allowLlmHeal),
  }).scalars;
  return {
    action: nameOf(VERIFIED_FACTORY_HEALER_ACTIONS, out["out.action"], "factory healer action"),
    usesLlm: flag(out["out.usesLlm"], "usesLlm"),
  };
}
