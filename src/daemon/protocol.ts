import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentDir } from "../core/agent-dir.js";
import type { OwnerHeartbeatFields } from "../core/atomic-write.js";
import type { AgentWorktreeMergeStrategy } from "../agents/worktree-manager.js";
import type { FabricWritePolicy, FabricAgentLineage } from "../agents/child-env.js";
import type {
  AgentUsage,
  CodingPipelineAutoMergeInput,
  CodingPipelineSettlement,
  CodingPipelineVerifyInput,
} from "../agents/types.js";
import type { FabricSkillSelectionInput } from "../core/main-skills-config.js";
import type { FabricScope } from "../protocol.js";
import type { FabricThinking } from "../thinking.js";

export const DAEMON_PROTOCOL_VERSION = 1 as const;
export const DAEMON_OWNER_FORMAT = 1 as const;
export const DAEMON_STATE_SCHEMA_VERSION = "v1" as const;
export const DAEMON_ENV_RUNTIME_DIR = "PI_FABRIC_DAEMON_DIR";
export const DAEMON_ENV_STATE_DIR = "PI_FABRIC_DAEMON_STATE_DIR";
export const DAEMON_ENV_SHARED = "PI_FABRIC_SHARED_DAEMON";

export const DEFAULT_DAEMON_MAX_SHARDS = 8;
export const DEFAULT_DAEMON_SHARD_SOFT_LIMIT = 64;
export const DEFAULT_DAEMON_IDLE_EXIT_MS = 120_000;
export const DEFAULT_DAEMON_CONTEXT_RETENTION_MS = 60_000;
export const DEFAULT_DAEMON_DOCUMENT_RETENTION_MS = 60_000;
/** Exit code signaling a supervisor (systemd RestartForceExitStatus=75) to respawn on reload. */
export const DAEMON_RELOAD_EXIT_CODE = 75 as const;

export type DaemonConversationKind = "session" | "agent" | "actor";

export type DaemonConversationStatus =
  | "idle"
  | "running"
  | "waiting"
  | "sleeping"
  | "completed"
  | "failed"
  | "stopped";

export type DaemonBashSandboxMode = "off" | "auto" | "bwrap" | "sandbox-exec";

export interface DaemonPaths {
  /** Short private dir (mode 0700) holding d.sock, owner.json, start.lock. */
  runtimeDir: string;
  /** Persistent dir (mode 0700) holding index.sqlite and shard-N.sqlite. */
  stateDir: string;
  /** Unix socket path (POSIX) or named pipe (Windows). */
  socketPath: string;
  ownerPath: string;
  stateOwnerPath: string;
  lockPath: string;
  logPath: string;
  indexDbPath: string;
  buildHash: string;
  agentDir: string;
}

export interface DaemonOwnerRecord extends OwnerHeartbeatFields {
  format: typeof DAEMON_OWNER_FORMAT;
  protocolVersion: typeof DAEMON_PROTOCOL_VERSION;
  pid: number;
  token: string;
  socketPath: string;
  stateDir: string;
  buildHash: string;
  agentDir: string;
  maxShards: number;
  startedAt: number;
  readyAt: number;
  managed?: string;
}

export interface DaemonModelSummary {
  provider: string;
  id: string;
  name: string;
  key: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  input: string[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export type DaemonWorktreeParkReason =
  | "dirty_parent"
  | "conflicts"
  | "diverged"
  | "post_merge_verify_failed";

export interface DaemonConversationWorktreeMeta {
  gitRoot: string;
  path: string;
  cwd: string;
  branch: string;
  baseRef?: string;
  backend?: "git" | "ovnfs";
  ovnfsName?: string;
  parkReason?: DaemonWorktreeParkReason;
  parkedAt?: number;
}

export interface DaemonParkedWorktreeSummary {
  conversationId: string;
  jobId?: string;
  name: string;
  kind: DaemonConversationKind;
  status: DaemonConversationStatus;
  cwd: string;
  worktree: DaemonConversationWorktreeMeta;
  existsOnDisk: boolean;
  updatedAt: number;
}

export interface DaemonListParkedWorktreesParams {
  includeUnparked?: boolean;
}

export interface DaemonConversationSummary {
  id: string;
  shardId: number;
  durableId: string;
  kind: DaemonConversationKind;
  name: string;
  cwd: string;
  projectRoot?: string;
  meshRoot?: string;
  parentId?: string;
  rootId?: string;
  status: DaemonConversationStatus;
  model?: string;
  thinking?: string;
  fullCodeMode: boolean;
  turns: number;
  toolCalls: number;
  usage: AgentUsage;
  lastError?: string;
  worktree?: DaemonConversationWorktreeMeta;
  createdAt: number;
  updatedAt: number;
}

export interface DaemonShardStatus {
  shardId: number;
  pid: number;
  inProcess: boolean;
  rssBytes: number;
  heapUsedBytes: number;
  activeConversations: number;
  totalConversations: number;
  watchedConversations: number;
}

export type DaemonFactoryJobKind = "prompt" | "agent" | "actor_turn";

export type DaemonFactoryJobStatus =
  | "WaitingDeps"
  | "Queued"
  | "Claimed"
  | "Running"
  | "Completed"
  | "RetryWait"
  | "DeadLetter"
  | "Cancelled";

export type DaemonFactoryDependencyFailurePolicy = "fail" | "block" | "skip";

export interface DaemonFactoryJob {
  id: string;
  pool: string;
  kind: DaemonFactoryJobKind;
  payload: Record<string, unknown>;
  status: DaemonFactoryJobStatus;
  priority: number;
  attempts: number;
  maxAttempts: number;
  nextRunAt: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  conversationId?: string;
  result?: unknown;
  error?: string;
  idempotencyKey?: string;
  rootId?: string;
  parentJobId?: string;
  dependsOn?: string[];
  onDependencyFailure?: DaemonFactoryDependencyFailurePolicy;
  cwd: string;
  repoRoot?: string;
  mergeOutcome?: "merged" | "parked";
  costUsd?: number;
  triggerSource?: string;
  /** Crash-resume checkpoint for coding pipeline jobs. Cleared on settle, retry, and cancel. */
  checkpoint?: DaemonFactoryJobCheckpoint;
}

export type CodingPipelineCheckpointStage =
  | "worktree_ready"
  | "initial_turn_done"
  | "verify_repair"
  | "committed"
  | "merged";

export interface DaemonFactoryJobCheckpoint {
  version: 1;
  /** True once a daemon restart recovered this job and a resume is allowed. */
  resumable: boolean;
  attempt: number;
  stage: CodingPipelineCheckpointStage;
  conversationId: string;
  worktree?: DaemonConversationWorktreeMeta;
  worktreeSetupDone?: boolean;
  /** JSON-safe serialized oracle baseline snapshot captured before the first turn. */
  oracleBaseline?: unknown;
  firstTurn?: { text?: string; usage?: AgentUsage };
  totalUsage?: AgentUsage;
  verify?: {
    phase: string;
    fixRounds: number;
    attempts: unknown[];
    tamperedFiles?: string[];
    oracleTampered?: boolean;
    activeRepairRound?: number;
    repairTurnDoneRound?: number;
  };
  commit?: CodingPipelineSettlement["commit"];
  merge?: CodingPipelineSettlement["merge"];
  recoveredAt?: number;
  updatedAt: number;
}

export interface DaemonFactoryEvent {
  seq: number;
  id: string;
  topic: string;
  source: string;
  scopeKey?: string;
  jobId?: string;
  conversationId?: string;
  cwd?: string;
  /** Actor whose turn caused this event. Used by loop guards. */
  originActorId?: string;
  /** Number of actor-to-actor hops already taken. Capped by the engine. */
  hopDepth?: number;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface DaemonFactoryEventsFilter {
  afterSeq?: number;
  topic?: string;
  limit?: number;
}

export interface DaemonFactoryEventWatchParams {
  topics?: string[];
  afterSeq?: number;
}

export interface DaemonFactoryDecisionSummary {
  id: string;
  title: string;
  status: string;
  createdAt?: number;
  options?: Array<{ id: string; label: string }>;
  question?: string;
  cwd?: string;
}

export interface DaemonFactoryDecisionListParams {
  cwd?: string;
  status?: string;
  limit?: number;
  allRepos?: boolean;
}

export interface DaemonFactoryDecisionAnswerParams {
  cwd?: string;
  id: string;
  answer: string;
  note?: string;
}

export interface DaemonFactoryDecisionCancelParams {
  cwd?: string;
  id: string;
  reason?: string;
}

export interface DaemonFactoryEnqueueParams {
  kind?: DaemonFactoryJobKind;
  task?: string;
  prompt?: string;
  actorId?: string;
  message?: string;
  data?: unknown;
  payload?: Record<string, unknown>;
  pool?: string;
  cwd?: string;
  repoRoot?: string;
  model?: string;
  thinking?: FabricThinking;
  tools?: readonly string[];
  systemPrompt?: string;
  maxTurns?: number;
  priority?: number;
  maxAttempts?: number;
  runAt?: number;
  idempotencyKey?: string;
  rootId?: string;
  parentJobId?: string;
  dependsOn?: readonly string[];
  onDependencyFailure?: DaemonFactoryDependencyFailurePolicy;
  name?: string;
  worktree?: boolean;
  worktreeSetup?: string;
  verify?: CodingPipelineVerifyInput;
  autoCommit?: boolean;
  autoMerge?: CodingPipelineAutoMergeInput;
  commitMessage?: string;
  seed?: "context-pack";
  injectUpstream?: boolean;
  baseRef?: string;
  baseJobId?: string;
  chainWorktree?: boolean;
  fallbackModels?: readonly string[];
  modelMatch?: "exact" | "fallback";
  skills?: FabricSkillSelectionInput;
}

export interface DaemonFactoryRetryParams {
  id: string;
  cascade?: boolean;
}

export type DaemonFactoryRetryResult = DaemonFactoryJob & {
  retriedDescendants?: string[];
};

export interface DaemonFactoryJobsFilter {
  status?: DaemonFactoryJobStatus;
  pool?: string;
  kind?: DaemonFactoryJobKind;
  cwd?: string;
  limit?: number;
  offset?: number;
}

export type DaemonFactoryScheduleKind = "cron" | "interval" | "once";

export interface DaemonFactoryBreakerLimits {
  maxConsecutiveFailures?: number;
  maxWindowSpendUsd?: number;
  spendWindowMs?: number;
  maxTriggersPerWindow?: number;
  triggerWindowMs?: number;
  cooldownMs?: number;
}

export interface DaemonFactoryBreakerState {
  scopeKey: string;
  state: "closed" | "open" | "half_open";
  consecutiveFailures: number;
  tripCount: number;
  trippedReason?: string;
  openedAt?: number;
  openUntil?: number;
  lastFailureAt?: number;
  lastSuccessAt?: number;
  windowSpendUsd: number;
  windowTriggers: number;
  updatedAt: number;
}

export interface DaemonFactorySchedule {
  id: string;
  name: string;
  kind: DaemonFactoryScheduleKind;
  cronExpr?: string;
  intervalMs?: number;
  runAt?: number;
  jobKind: DaemonFactoryJobKind;
  payload: Record<string, unknown>;
  pool: string;
  priority: number;
  maxAttempts: number;
  enabled: boolean;
  limits?: DaemonFactoryBreakerLimits;
  nextRunAt?: number;
  lastRunAt?: number;
  createdAt: number;
  updatedAt: number;
  cwd: string;
}

export interface DaemonFactoryScheduleUpsertParams {
  id?: string;
  name: string;
  kind: DaemonFactoryScheduleKind;
  cronExpr?: string;
  intervalMs?: number;
  runAt?: number;
  jobKind?: DaemonFactoryJobKind;
  payload: Record<string, unknown>;
  skills?: FabricSkillSelectionInput;
  pool?: string;
  priority?: number;
  maxAttempts?: number;
  enabled?: boolean;
  limits?: DaemonFactoryBreakerLimits;
  cwd?: string;
}

export interface DaemonFactoryActorDefinition {
  instructions: string;
  model?: string;
  thinking?: FabricThinking;
  skills?: FabricSkillSelectionInput;
  tools?: readonly string[];
  topics?: readonly string[];
  delivery?: "mailbox" | "steer" | "followUp" | "nextTurn";
  responseMode?: "text" | "directive";
  triggerTurn?: boolean;
  coalesce?: boolean;
  timeoutMs?: number;
  extensions?: boolean;
  maxTurns?: number;
  limits?: DaemonFactoryBreakerLimits;
}

export interface DaemonFactoryActor {
  id: string;
  name: string;
  cwd: string;
  meshRoot?: string;
  definition: DaemonFactoryActorDefinition;
  status: "idle" | "running" | "stopped" | "error";
  enabled: boolean;
  lastRunAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  cursorOffset: number;
  cursorSeq?: number;
  /** Highest factory event seq already considered for this actor. */
  factoryCursorSeq?: number;
}

export interface DaemonFactoryActorUpsertParams {
  id?: string;
  name: string;
  cwd: string;
  meshRoot?: string;
  definition: DaemonFactoryActorDefinition;
  enabled?: boolean;
}

export interface DaemonFactoryStatusSnapshot {
  jobs: Record<DaemonFactoryJobStatus, number>;
  totalJobs: number;
  activeJobs: number;
  schedules: number;
  enabledSchedules: number;
  actors: number;
  enabledActors: number;
  pins: number;
  maxConcurrent: number;
  openBreakers?: number;
  rollingSpendUsd?: number;
  parkedWorktrees?: number;
  rssBytes?: number;
  rssLimitBytes?: number;
  rssBackpressure?: boolean;
}

export interface DaemonGcParams {
  dryRun?: boolean;
  olderThanDays?: number;
  pruneLegacyDirs?: boolean;
  pruneParkedWorktrees?: boolean;
  pruneClosedBreakers?: boolean;
  pruneTerminalSessions?: boolean;
  checkpointWal?: boolean;
  rotateLog?: boolean;
}

export interface DaemonGcResult {
  dryRun: boolean;
  prunedConversations: number;
  prunedSessions?: number;
  prunedFactoryJobs: number;
  prunedLegacyDirs: string[];
  freedBytes: number;
  prunedParkedWorktrees?: number;
  prunedClosedBreakers?: number;
  prunedStaleMergeTrials?: number;
  walCheckpointed?: boolean;
  logRotated?: boolean;
}

export interface DaemonFactoryRepoRecord {
  repoRoot: string;
  enabled: boolean;
  manifestHash?: string;
  lastSyncedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DaemonFactoryRepoSyncResult {
  repoRoot: string;
  synced: boolean;
  skipped?: boolean;
  schedulesUpserted: number;
  schedulesRemoved: number;
  actorsUpserted: number;
  actorsRemoved: number;
  error?: string;
}

export interface DaemonReloadResult {
  reloading: boolean;
  exitCode: number;
  drainedJobs: number;
}

export interface DaemonStatusSnapshot {
  pid: number;
  protocolVersion: typeof DAEMON_PROTOCOL_VERSION;
  buildHash: string;
  socketPath: string;
  stateDir: string;
  startedAt: number;
  uptimeMs: number;
  connectedClients: number;
  maxShards: number;
  totalConversations: number;
  activeConversations: number;
  totalRssBytes: number;
  shards: DaemonShardStatus[];
  factory?: DaemonFactoryStatusSnapshot;
}

export interface DaemonCreateConversationParams {
  id?: string;
  kind?: DaemonConversationKind;
  name?: string;
  cwd: string;
  projectRoot?: string;
  meshRoot?: string;
  parentId?: string;
  rootId?: string;
  model?: string;
  provider?: string;
  modelMatch?: "exact" | "fallback";
  thinking?: FabricThinking;
  tools?: readonly string[];
  excludeTools?: readonly string[];
  noTools?: boolean;
  fullCodeMode?: boolean;
  recursive?: boolean;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  maxTurns?: number;
  compaction?: {
    enabled?: boolean;
    reserveTokens?: number;
    keepRecentTokens?: number;
    backgroundTokens?: number;
  };
  writePolicy?: FabricWritePolicy;
  scope?: Readonly<FabricScope>;
  lineage?: FabricAgentLineage;
  childSkills?: { catalog: readonly string[]; noSkills?: boolean };
  hashline?: boolean;
  fallbackModels?: readonly string[];
  skills?: unknown;
  bashSandbox?: DaemonBashSandboxMode;
  approvalMode?: "allow" | "ask";
  /** Whether bridged third-party Pi ExtensionAPI extensions (tools/hooks/sections) are enabled for this conversation (default true). */
  piExtensionsEnabled?: boolean;
  /** Whether repo AGENTS.md/CLAUDE.md project context files are injected (default true). */
  projectContext?: boolean;
  schema?: Record<string, unknown>;
  /** Optional seed messages (e.g. from fork/handoff) to write into the initial transcript. */
  seedMessages?: Array<{ role: "user" | "assistant"; content: unknown; timestamp?: number }>;
  /** Optional explicit shard index override (used by benchmarks/tests). */
  shardId?: number;
  /** When true and `id` already exists on a shard, reconfigure it in place instead of ignoring changes. */
  updateIfExists?: boolean;
  worktree?: DaemonConversationWorktreeMeta;
}

export interface DaemonConversationDiffParams {
  conversationId: string;
  maxChars?: number;
  files?: readonly string[];
}

export interface DaemonConversationMergeParams {
  conversationId: string;
  strategy?: AgentWorktreeMergeStrategy;
  commitMessage?: string;
  dryRun?: boolean;
  cleanup?: boolean;
  deleteBranch?: boolean;
  autoCommit?: boolean;
  parkOnDirtyParent?: boolean;
  verify?: CodingPipelineVerifyInput;
  onlyWhenBaseMoved?: boolean;
  autoRebase?: boolean;
}

export interface DaemonConversationCleanupWorktreeParams {
  conversationId: string;
  deleteBranch?: boolean;
}

export interface DaemonFactoryJobDiffParams {
  id: string;
  maxChars?: number;
  files?: readonly string[];
}

export interface DaemonFactoryJobMergeParams {
  id: string;
  strategy?: AgentWorktreeMergeStrategy;
  commitMessage?: string;
  dryRun?: boolean;
  cleanup?: boolean;
  deleteBranch?: boolean;
  autoCommit?: boolean;
  parkOnDirtyParent?: boolean;
  verify?: CodingPipelineVerifyInput;
  onlyWhenBaseMoved?: boolean;
  autoRebase?: boolean;
}

export interface DaemonDeleteConversationResult {
  deleted: boolean;
  conversationId?: string;
}

export interface DaemonSubmitParams {
  conversationId: string;
  content: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  requestId?: string;
  whenBusy?: "followUp" | "steer" | "reject";
  whenIdle?: "reject";
  schema?: Record<string, unknown>;
  verify?: CodingPipelineVerifyInput;
}

export interface DaemonConfigureParams {
  conversationId: string;
  model?: string | null;
  thinking?: FabricThinking | null;
  tools?: readonly string[] | null;
  excludeTools?: readonly string[] | null;
  noTools?: boolean;
  fullCodeMode?: boolean;
  recursive?: boolean;
  piExtensionsEnabled?: boolean;
  cwd?: string;
  name?: string;
  systemPrompt?: string | null;
  appendSystemPrompt?: string | null;
  writePolicy?: FabricWritePolicy | null;
  scope?: Readonly<FabricScope> | null;
  lineage?: FabricAgentLineage | null;
  childSkills?: { catalog: readonly string[]; noSkills?: boolean } | null;
  hashline?: boolean | null;
  fallbackModels?: readonly string[] | null;
  skills?: unknown;
  bashSandbox?: DaemonBashSandboxMode | null;
  schema?: Record<string, unknown> | null;
  modelMatch?: "exact" | "fallback" | null;
  maxTurns?: number | null;
  compaction?: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number; backgroundTokens?: number } | null;
}

export interface DaemonWatchParams {
  conversationId: string;
  subscriptionId?: string;
  window?: { from?: number; min?: number; max?: number };
  /** True when the watcher is an interactive TUI client capable of rendering UI effects and answering blocking UI prompts. */
  interactiveUi?: boolean;
}

export interface DaemonEntriesParams {
  conversationId: string;
  before?: number;
  after?: number;
  limit?: number;
  order?: "ascending" | "descending";
}

export interface DaemonListConversationsParams {
  cwd?: string;
  kind?: DaemonConversationKind;
  parentId?: string;
  rootId?: string;
  status?: DaemonConversationStatus;
  limit?: number;
  offset?: number;
}

export interface DaemonAnswerApprovalParams {
  conversationId: string;
  taskId: number;
  key: string;
  allow: boolean;
  reason?: string;
}

export interface DaemonBashExecParams {
  cwd: string;
  command: string;
  timeoutMs?: number;
  conversationId?: string;
}

export interface DaemonCommandInfo {
  name: string;
  description?: string;
  source: string;
}

export interface DaemonRunCommandParams {
  conversationId: string;
  name: string;
  args?: string;
}

export interface DaemonShortcutInfo {
  shortcut: string;
  description?: string;
  source: string;
}

export interface DaemonRunShortcutParams {
  conversationId: string;
  shortcut: string;
}

export interface DaemonDiscoveredResources {
  skillPaths: string[];
  promptPaths: string[];
  themePaths: string[];
}

export interface DaemonBeforeSwitchParams {
  conversationId: string;
  reason: "new" | "resume";
  targetConversationId?: string;
}

export type DaemonMarkdownMessageType = "user" | "assistant" | "assistant-thinking";

export interface DaemonTransformMarkdownParams {
  conversationId: string;
  markdown: string;
  messageType: DaemonMarkdownMessageType;
  messageId?: string;
  timestamp?: string;
}

export type DaemonUiEffect =
  | { op: "notify"; message: string; level?: "info" | "warning" | "error" }
  | { op: "set_status"; key: string; text?: string }
  | { op: "set_widget"; key: string; lines?: string[]; placement?: "aboveEditor" | "belowEditor" }
  | { op: "set_working_message"; message?: string }
  | { op: "set_working_visible"; visible: boolean }
  | { op: "set_hidden_thinking_label"; label?: string }
  | { op: "set_title"; title: string }
  | { op: "set_editor_text"; text: string }
  | { op: "paste_to_editor"; text: string }
  | { op: "set_tools_expanded"; expanded: boolean };

export interface DaemonUiStateSnapshot {
  statuses: Record<string, string>;
  widgets: Record<string, { lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
  workingMessage?: string;
  workingVisible: boolean;
  hiddenThinkingLabel?: string;
  title?: string;
  editorText?: string;
  toolsExpanded: boolean;
}

export type DaemonUiPromptKind = "select" | "confirm" | "input" | "editor";

export interface DaemonUiPromptRequest {
  requestId: string;
  conversationId: string;
  kind: DaemonUiPromptKind;
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeoutMs?: number;
  requestedAt: number;
}

export interface DaemonAnswerUiPromptParams {
  requestId: string;
  cancelled?: boolean;
  value?: string;
  confirmed?: boolean;
}

export interface DaemonUiPromptResult {
  cancelled: boolean;
  value?: string;
  confirmed?: boolean;
}

export interface DaemonSyncUiClientStateParams {
  conversationId: string;
  editorText?: string;
  toolsExpanded?: boolean;
}

export interface DaemonPendingApproval {
  conversationId: string;
  taskId: number;
  key: string;
  toolName: string;
  arguments: Record<string, unknown>;
  reason: string;
  requestedAt: number;
}

export interface DaemonRpcRequest {
  type: "req";
  id: number;
  method: string;
  params?: unknown;
}

export interface DaemonRpcResponse {
  type: "res";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { message: string; code?: string };
}

export interface DaemonRpcEvent {
  type: "event";
  subscriptionId: string;
  event:
    | { kind: "watch_snapshot"; conversationId: string; view: unknown }
    | { kind: "watch_delta"; conversationId: string; ops: unknown[]; retired?: boolean }
    | { kind: "watch_end"; conversationId: string; reason: string; error?: string }
    | { kind: "approval_request"; approval: DaemonPendingApproval }
    | { kind: "submission_settled"; conversationId: string; submissionId: number; status: "done" | "unanswered"; reason?: string; answerEntryId?: number; text?: string; structured?: unknown; error?: string; usage?: AgentUsage; pipeline?: CodingPipelineSettlement; worktree?: DaemonConversationWorktreeMeta }
    | { kind: "bash_output"; stream: "stdout" | "stderr"; chunk: string }
    | { kind: "ui_effect"; conversationId: string; effect: DaemonUiEffect }
    | { kind: "ui_state"; conversationId: string; state: DaemonUiStateSnapshot }
    | { kind: "ui_prompt_request"; prompt: DaemonUiPromptRequest }
    | { kind: "ui_prompt_cancelled"; conversationId: string; requestId: string }
    | { kind: "factory_event"; event: DaemonFactoryEvent };
}

export type DaemonWireMessage = DaemonRpcRequest | DaemonRpcResponse | DaemonRpcEvent;

/**
 * Compute a stable short build tag identifying this pi-fabric installation so
 * multiple Pi and pi-fabric processes using the same package share one daemon,
 * while an upgraded build starts a fresh compatible daemon beside it.
 */
export function computeDaemonBuildHash(moduleUrl = import.meta.url): string {
  try {
    const file = fileURLToPath(moduleUrl);
    const dir = path.dirname(file);
    // Walk up to package.json so source runs and built dist/ builds each get a stable tag.
    let current = dir;
    for (let i = 0; i < 6; i++) {
      const pkg = path.join(current, "package.json");
      if (fs.existsSync(pkg)) {
        const raw = fs.readFileSync(pkg, "utf8");
        const parsed = JSON.parse(raw) as { name?: string; version?: string };
        if (parsed.name === "pi-fabric") {
          const distEntry = path.join(current, "dist", "daemon", "server.js");
          const contentHash = fs.existsSync(distEntry)
            ? createHash("sha256").update(fs.readFileSync(distEntry)).digest("hex").slice(0, 12)
            : createHash("sha256").update(current).digest("hex").slice(0, 12);
          return createHash("sha256")
            .update(`pi-fabric@${parsed.version ?? "0.0.0"}:${contentHash}`)
            .digest("hex")
            .slice(0, 12);
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    // Fallback below.
  }
  return createHash("sha256").update(moduleUrl).digest("hex").slice(0, 12);
}

/**
 * Resolve user-scoped daemon runtime & state paths. Keeps POSIX Unix socket
 * paths well under macOS's 104-byte sun_path limit.
 */
export function resolveDaemonPaths(options: {
  agentDir?: string;
  runtimeDir?: string;
  stateDir?: string;
  buildHash?: string;
} = {}): DaemonPaths {
  const agentDir = path.resolve(options.agentDir ?? resolveAgentDir());
  const buildHash = options.buildHash ?? computeDaemonBuildHash();
  const agentHash = createHash("sha256").update(agentDir).digest("hex").slice(0, 8);
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : createHash("sha256").update(os.userInfo().username).digest("hex").slice(0, 8);

  const envRuntime = process.env[DAEMON_ENV_RUNTIME_DIR]?.trim();
  const envState = process.env[DAEMON_ENV_STATE_DIR]?.trim();

  const runtimeDir = path.resolve(
    options.runtimeDir ??
      (envRuntime || path.join(os.tmpdir(), `pf-${uid}-${agentHash}-${buildHash.slice(0, 8)}`)),
  );
  const stateDir = path.resolve(
    options.stateDir ??
      (envState || path.join(agentDir, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION)),
  );

  const pipeKey = createHash("sha256").update(`${runtimeDir}:${uid}:${buildHash}`).digest("hex").slice(0, 16);
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\pi-fabric-${pipeKey}`
    : path.join(runtimeDir, "d.sock");

  return {
    runtimeDir,
    stateDir,
    socketPath,
    ownerPath: path.join(runtimeDir, "owner.json"),
    stateOwnerPath: path.join(stateDir, "owner.json"),
    lockPath: path.join(runtimeDir, "start.lock"),
    logPath: path.join(runtimeDir, "daemon.log"),
    indexDbPath: path.join(stateDir, "index.sqlite"),
    buildHash,
    agentDir,
  };
}

/**
 * Resolve the absolute path to `daemon/bootstrap.{ts,js}` or
 * `daemon/shard-bootstrap.{ts,js}` even when the caller was code-split into
 * `dist/chunks/`.
 */
export function resolveDaemonEntry(name: "bootstrap" | "shard-bootstrap", fromUrl: string): string {
  const fromPath = fileURLToPath(fromUrl);
  const ext = fromPath.endsWith(".ts") ? ".ts" : ".js";
  let dir = path.dirname(fromPath);
  for (let i = 0; i < 4; i++) {
    const direct = path.join(dir, `${name}${ext}`);
    if (fs.existsSync(direct)) return direct;
    const nested = path.join(dir, "daemon", `${name}${ext}`);
    if (fs.existsSync(nested)) return nested;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(path.dirname(fromPath), `${name}${ext}`);
}

/** Serialize one wire message as a single newline-delimited JSON line. */
export function encodeWireMessage(message: DaemonWireMessage): string {
  return `${JSON.stringify(message)}\n`;
}

/** Stateful NDJSON line splitter for socket streams. */
export class NdjsonDecoder {
  #buffer = "";
  readonly #maxLineBytes: number;

  constructor(maxLineBytes = 16 * 1024 * 1024) {
    this.#maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer | string): DaemonWireMessage[] {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const buf = this.#buffer ? this.#buffer + text : text;
    this.#buffer = buf;
    const assertWithinLimit = (value: string): void => {
      if (Buffer.byteLength(value) > this.#maxLineBytes) {
        this.#buffer = "";
        throw new Error(`Daemon IPC line exceeded ${this.#maxLineBytes} bytes`);
      }
    };
    const messages: DaemonWireMessage[] = [];
    let offset = 0;
    for (;;) {
      const nl = buf.indexOf("\n", offset);
      if (nl < 0) break;
      const rawLine = buf.slice(offset, nl);
      offset = nl + 1;
      assertWithinLimit(rawLine);
      const line = rawLine.trim();
      if (!line) continue;
      messages.push(JSON.parse(line) as DaemonWireMessage);
    }
    const tail = offset > 0 ? buf.slice(offset) : buf;
    this.#buffer = tail;
    assertWithinLimit(tail);
    return messages;
  }
}
