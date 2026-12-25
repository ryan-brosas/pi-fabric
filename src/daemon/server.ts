import { execFile as execFileCb, fork, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Models } from "@earendil-works/pi-ai";
import type { Extension, ModelRef, Storage } from "@earendil-works/pi-durable";
import {
  formatShortLockOwner,
  ownerHeartbeatFields,
  reapStaleShortLock,
  recordOwnerLiveness,
  releaseShortLock,
  startOwnerHeartbeat,
  tryAcquireShortLock,
  writeJsonAtomic,
} from "../core/atomic-write.js";
import {
  checkWritePolicyRequest,
  resolveChildWritePolicy,
} from "../agents/child-env.js";
import type {
  AgentChildQuestionRequest,
  AgentChildQuestionResponse,
  AgentRunRequest,
  AgentRunResult,
  AgentUsage,
  CodingPipelineAutoMergeConfig,
  CodingPipelineSettlement,
  CodingPipelineVerifyInput,
} from "../agents/types.js";
import type { AgentManager } from "../agents/manager.js";
import type { FabricThinking } from "../thinking.js";
import type {
  CodingPipelineVerifyAttempt,
  VerifyOraclePolicy,
  VerifySandboxMode,
} from "../core/verify-types.js";
import { contextPackFromDaemonEntries } from "../agents/fork-seed.js";
import {
  captureOracleBaseline,
  isGitRepository,
  normalizeAutoMergeConfig,
  normalizeVerifyConfig,
  recordPipelineObservations,
  runVerifyFixLoop,
  type CodingPipelineDefaults,
  type OracleBaselineSnapshot,
  type ResolvedVerifyConfig,
} from "../agents/coding-pipeline.js";
import {
  WorktreeManager,
  type AgentWorktreeDiffResult,
  type AgentWorktreeMergeResult,
  type AgentWorktreeMergeStrategy,
  type AgentWorktreeMergeVerifyOptions,
  type WorktreeLease,
} from "../agents/worktree-manager.js";
import type { FabricDurableProvider } from "../durable-extension.js";
import {
  decideDaemonAuth,
  decideDaemonShardRoute,
  stepDaemonIdle,
  stepDaemonUiPrompt,
  type VerifiedIdleState,
  type VerifiedUiPromptPhase,
  type VerifiedVerifyGatePhase,
} from "../verified/daemon.js";
import { budgetAdmits } from "../verified/budget.js";
import { DEFAULT_FABRIC_CONFIG, loadFabricConfig, loadFabricConfigForScope, type FabricAgentConfig, type FabricAgentRunner, type FabricConfig } from "../config.js";
import {
  assertKnownSkillPack,
  sanitizeFactorySkillsInput,
  type FabricMainSkillsConfig,
  type FabricSkillPack,
  type FabricSkillSelectionInput,
} from "../core/main-skills-config.js";
import { loadRunnerModules } from "../agents/runner-modules.js";
import { preserveOvnfsBranch } from "../agents/ovnfs-worktree.js";
import { removeWorktree } from "../agents/clone-first-worktree.js";
import type { FabricModelAliases } from "../core/model-aliases.js";
import { buildUpstreamDagHandoff, resolveUpstreamWorktreeStartPoint, type DaemonDagUpstreamEntry } from "./dag-handoff.js";
import { pickAttemptModel, resolveDaemonChildSkills, resolveDaemonModelSelection } from "./model-failover.js";
import { routeChildQuestion } from "../decisions/host.js";
import {
  DecisionStore,
  type DecisionChange,
  type DecisionRecord,
  type DecisionStatus,
} from "../decisions/store.js";
import { MeshStore } from "../mesh/store.js";
import { DaemonDecisionSweeper } from "./decision-sweeper.js";
import { DaemonFactoryHealer } from "./factory-healer.js";
import { reconcileRepoManifest, removeRepoManifestEntries } from "./factory-manifest.js";
import { rotateLogFileIfNeeded } from "./log-rotation.js";
import { matchFactoryTopic, MAX_STORED_FACTORY_EVENTS } from "./factory-events.js";
import {
  buildCheckpoint,
  canResumeCheckpoint,
  deserializeOracleBaseline,
  serializeOracleBaseline,
  stageAtLeast,
  type CheckpointPatch,
} from "./pipeline-checkpoint.js";
import {
  sanitizeAutoMergeInput,
  sanitizePipelineFields,
  sanitizeVerifyInput,
} from "./pipeline-validation.js";
import {
  SHARD_BASH_SANDBOX_FLAG,
  SHARD_DEFAULT_HASHLINE_FLAG,
  SHARD_MODEL_ALIASES_FLAG,
} from "./shard-worker.js";
import { DaemonFactoryEngine } from "./factory-engine.js";
import { DaemonFactoryStore } from "./factory-store.js";
import { DaemonIndexDb } from "./index-db.js";
import {
  DAEMON_OWNER_FORMAT,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_RELOAD_EXIT_CODE,
  DAEMON_STATE_SCHEMA_VERSION,
  DEFAULT_DAEMON_CONTEXT_RETENTION_MS,
  DEFAULT_DAEMON_DOCUMENT_RETENTION_MS,
  DEFAULT_DAEMON_IDLE_EXIT_MS,
  DEFAULT_DAEMON_MAX_SHARDS,
  DEFAULT_DAEMON_SHARD_SOFT_LIMIT,
  encodeWireMessage,
  NdjsonDecoder,
  resolveDaemonEntry,
  resolveDaemonPaths,
  type DaemonAnswerApprovalParams,
  type DaemonAnswerUiPromptParams,
  type DaemonBashExecParams,
  type DaemonBeforeSwitchParams,
  type DaemonCommandInfo,
  type DaemonConfigureParams,
  type DaemonConversationCleanupWorktreeParams,
  type DaemonConversationDiffParams,
  type DaemonConversationMergeParams,
  type DaemonConversationSummary,
  type DaemonConversationWorktreeMeta,
  type DaemonCreateConversationParams,
  type DaemonDiscoveredResources,
  type DaemonEntriesParams,
  type DaemonFactoryActor,
  type DaemonFactoryActorUpsertParams,
  type DaemonFactoryDecisionAnswerParams,
  type DaemonFactoryDecisionCancelParams,
  type DaemonFactoryDecisionListParams,
  type DaemonFactoryDecisionSummary,
  type DaemonFactoryEnqueueParams,
  type DaemonFactoryEvent,
  type DaemonFactoryEventsFilter,
  type DaemonFactoryEventWatchParams,
  type DaemonFactoryJob,
  type DaemonFactoryJobCheckpoint,
  type DaemonFactoryJobDiffParams,
  type DaemonFactoryJobMergeParams,
  type DaemonFactoryJobsFilter,
  type DaemonFactoryRepoRecord,
  type DaemonFactoryRepoSyncResult,
  type DaemonFactoryScheduleUpsertParams,
  type DaemonGcParams,
  type DaemonBashSandboxMode,
  type DaemonGcResult,
  type DaemonListConversationsParams,
  type DaemonListParkedWorktreesParams,
  type DaemonModelSummary,
  type DaemonOwnerRecord,
  type DaemonParkedWorktreeSummary,
  type DaemonPaths,
  type DaemonPendingApproval,
  type DaemonReloadResult,
  type DaemonRpcEvent,
  type DaemonRpcRequest,
  type DaemonRunCommandParams,
  type DaemonRunShortcutParams,
  type DaemonShardStatus,
  type DaemonShortcutInfo,
  type DaemonStatusSnapshot,
  type DaemonSubmitParams,
  type DaemonSyncUiClientStateParams,
  type DaemonTransformMarkdownParams,
  type DaemonUiEffect,
  type DaemonUiPromptRequest,
  type DaemonDeleteConversationResult,
  type DaemonUiPromptResult,
  type DaemonUiStateSnapshot,
  type DaemonWatchParams,
  type DaemonWireMessage,
} from "./protocol.js";
import { DaemonShard, type DaemonShardCoordinatorBridge, type DaemonWatchCallbacks } from "./shard.js";
import type { DaemonConversationMeta } from "./policy-extension.js";
import type { PiExtensionFactoryEntry } from "./pi-extension-bridge.js";

export interface DaemonServerOptions {
  agentDir?: string;
  runtimeDir?: string;
  stateDir?: string;
  buildHash?: string;
  maxShards?: number;
  shardSoftLimit?: number;
  idleExitMs?: number;
  contextRetentionMs?: number;
  documentRetentionMs?: number;
  /** Run all shards in-process instead of forking child processes (auto-enabled when custom JS models/extensions/providers/storageFactory/factories are supplied). */
  inProcessShards?: boolean;
  /** Optional injected Models factory for offline tests/benchmarks/embedders. */
  models?: Models;
  listModels?: () => DaemonModelSummary[];
  defaultModel?: () => ModelRef | undefined;
  /** Additional pi-durable extensions (e.g. anchor-aware read, custom tools, hooks, sections) installed on every shard. */
  extensions?: readonly Extension[];
  /** When true, omit built-in coding tools so embedded `extensions` can replace them cleanly. */
  replaceCodingTools?: boolean;
  /** Extra or overridden `fabric_exec` guest providers merged on top of built-in `pi`, `mesh`, `state`, `agents`. */
  providers?: Readonly<Record<string, FabricDurableProvider>>;
  /** Optional custom pi-durable `Storage` factory for embedded hosts (defaults to `openNodeSqliteStorage`). */
  storageFactory?: (shardId: number, dbPath: string) => Promise<Storage>;
  /** Automatically bridge compatible Pi ExtensionAPI extensions (providers, tools, hooks) inside shards (default true). */
  bridgePiExtensions?: boolean;
  /** Auto-discover Pi extensions from settings.json / .pi/extensions (defaults to true when using default ModelRuntime). */
  loadPiExtensions?: boolean;
  /** Explicit Pi extension file paths to bridge into shards. */
  piExtensionPaths?: readonly string[];
  /** Explicit inline Pi ExtensionFactory instances to bridge into shards (auto-enables inProcessShards). */
  piExtensionFactories?: readonly PiExtensionFactoryEntry[];
  /** Explicit native `pi-durable` extension module paths to load directly. */
  durableExtensionPaths?: readonly string[];
  /** Max concurrent daemon factory jobs (default 4). */
  factoryMaxConcurrent?: number;
  /** Soft RSS ceiling in MiB before factory job claims pause (0 disables). */
  factoryMaxRssMb?: number;
  /** Periodic auto-GC interval in ms for the daemon factory (0 disables). */
  factoryAutoGcIntervalMs?: number;
  /** Retention window in days for factory auto-GC. */
  factoryAutoGcOlderThanDays?: number;
  /** Whether factory auto-GC prunes aged parked worktrees on terminal conversations. */
  factoryAutoGcPruneParkedWorktrees?: boolean;
  /** Whether factory auto-GC prunes non-current state siblings. */
  factoryAutoGcPruneLegacyDirs?: boolean;
  /** Whether factory auto-GC prunes aged terminal user sessions (never actor rows). */
  factoryAutoGcPruneTerminalSessions?: boolean;
  /** Max daemon.log size in bytes before auto-GC / requested log rotation rotates it. */
  factoryAutoGcLogMaxBytes?: number;
  /** Active sweep interval in ms for decision deadlines (0 disables periodic sweep). */
  factoryDecisionSweepIntervalMs?: number;
  /** Exit with code 75 when daemon entrypoint changes on disk and daemon is idle. */
  factoryAutoReloadOnBuildChange?: boolean;
  /** Poll interval in ms when factoryAutoReloadOnBuildChange is enabled. */
  factoryBuildWatchIntervalMs?: number;
  /** Override disk paths watched by factoryAutoReloadOnBuildChange (primarily for tests). */
  factoryBuildWatchPaths?: readonly string[];
  /** Maximum time in ms daemon.reload waits for active jobs/pipelines to drain (default 5000). */
  factoryReloadDrainTimeoutMs?: number;
  /** Enable built-in factory self-healer. */
  factoryHealerEnabled?: boolean;
  /** Max zero-LLM deterministic heal retries before escalating/LLM-healing. */
  factoryHealerMaxDeterministicAttempts?: number;
  /** Max bounded LLM heal jobs per target. */
  factoryHealerMaxLlmAttempts?: number;
  /** Opt-in: allow single-shot LLM heal jobs for code/conflict failures. */
  factoryHealerAllowLlm?: boolean;
  /** Override base retry backoff delay for deterministic healer attempts (testing/benchmarks). */
  factoryHealerBaseRetryDelayMs?: number;
  /** Hook invoked with DAEMON_RELOAD_EXIT_CODE after graceful shutdown on daemon.reload. */
  onReloadRequested?: (exitCode: number) => void;
  /** Max active nested child agents per root conversation (0 disables, default 0). */
  maxConcurrentAgents?: number;
  /** Max nested child agent recursion depth (0 disables, default 4). */
  maxAgentDepth?: number;
  /** Soft budget ceiling in USD per root conversation for nested agents (0 disables, default 0). */
  budgetUsd?: number;
  /** Opt-in: dispatch desktop notifications on Linux when factory jobs settle. */
  desktopNotifications?: boolean;
  /** Override whether starting against a stateDir owned by a different build supersedes the older daemon via graceful IPC shutdown. */
  supersedeOlderBuild?: boolean;
  /** Override named factory/daemon skill packs (`skills.packs` from global config when omitted). */
  skillPacks?: Readonly<Record<string, FabricSkillPack>>;
  /** Override default skills selection for factory jobs/actors that omit `skills`. */
  factoryDefaultSkills?: FabricSkillSelectionInput;
  /** Override skills selection for self-healer LLM repair jobs (`false` disables). */
  factoryHealerSkills?: FabricSkillSelectionInput;
  /** Override home directory scanned for `<homeDir>/.agents/skills`; pass `""` to disable in isolated tests. */
  skillHomeDir?: string;
}

interface ShardHandle {
  readonly shardId: number;
  readonly inProcess: boolean;
  status(): Promise<DaemonShardStatus>;
  listModels(refresh?: boolean): Promise<DaemonModelSummary[]>;
  defaultModelRef(): Promise<string | undefined>;
  listCommands(): Promise<DaemonCommandInfo[]>;
  runCommand(conversationId: string, name: string, args?: string): Promise<{ handled: boolean; output?: string }>;
  listShortcuts(): Promise<DaemonShortcutInfo[]>;
  runShortcut(conversationId: string, shortcut: string): Promise<{ handled: boolean; output?: string }>;
  listResources(): Promise<DaemonDiscoveredResources>;
  hasMarkdownTransformers(): Promise<boolean>;
  transformMarkdown(params: DaemonTransformMarkdownParams): Promise<string>;
  beforeSwitch(params: DaemonBeforeSwitchParams): Promise<{ cancel: boolean }>;
  setInteractiveUi(conversationId: string, active: boolean): Promise<void>;
  /** Route a child agent's question through the conversation's bridged UI; undefined when it has no Pi extension bridge. */
  routeChildQuestion(
    conversationId: string,
    request: AgentChildQuestionRequest,
    options: { questionRenderers?: boolean },
  ): Promise<AgentChildQuestionResponse | undefined>;
  syncUiClientState(params: DaemonSyncUiClientStateParams): Promise<void>;
  createConversation(params: DaemonCreateConversationParams): Promise<DaemonConversationSummary>;
  getConversation(id: string): Promise<DaemonConversationSummary>;
  submit(params: DaemonSubmitParams): Promise<{ submissionId: number; conversationId: string }>;
  continueConversation(id: string): Promise<{ submissionId: number; conversationId: string }>;
  abort(id: string): Promise<void>;
  configure(params: DaemonConfigureParams): Promise<DaemonConversationSummary>;
  deleteConversation(id: string): Promise<{ deleted: boolean }>;
  compact(id: string, instructions?: string): Promise<{ taskId: number }>;
  fork(id: string, entryId: number, newId?: string, name?: string): Promise<DaemonConversationSummary>;
  entries(params: DaemonEntriesParams): Promise<{ items: unknown[]; next?: unknown }>;
  watch(subscriptionId: string, params: DaemonWatchParams, callbacks: DaemonWatchCallbacks): Promise<void>;
  unwatch(subscriptionId: string): Promise<void>;
  answerApproval(params: DaemonAnswerApprovalParams): Promise<string>;
  execBash(params: DaemonBashExecParams): Promise<{ exitCode: number; output: string }>;
  close(): Promise<void>;
}

interface ClientConnection {
  readonly id: string;
  readonly socket: net.Socket;
  authenticated: boolean;
  readonly subscriptions: Map<string, { shardId: number; conversationId: string; interactiveUi: boolean }>;
}

interface FactoryEventWatcher {
  readonly client: ClientConnection;
  readonly topics?: readonly string[];
  lastSentSeq: number;
}

const matchesFactoryTopics = (topics: readonly string[] | undefined, topic: string): boolean => {
  if (!topics || topics.length === 0) return true;
  return topics.some((pattern) => matchFactoryTopic(pattern, topic));
};

const toDecisionSummary = (record: DecisionRecord, cwd: string): DaemonFactoryDecisionSummary => ({
  id: record.id,
  title: record.title,
  status: record.status,
  createdAt: record.createdAt,
  ...(record.options ? { options: record.options.map((o) => ({ id: o.id, label: o.label })) } : {}),
  ...(record.body !== undefined ? { question: record.body } : {}),
  cwd,
});

interface PendingUiPromptEntry {
  phase: VerifiedUiPromptPhase;
  ownerClientId: string;
  ownerSubscriptionId: string;
  conversationId: string;
  prompt: DaemonUiPromptRequest;
  resolve: (result: DaemonUiPromptResult) => void;
  timer?: NodeJS.Timeout;
}

interface SettlementResult {
  conversationId: string;
  submissionId: number;
  status: "done" | "unanswered";
  reason?: string;
  answerEntryId?: number;
  text?: string;
  structured?: unknown;
  error?: string;
  usage?: AgentUsage;
  pipeline?: CodingPipelineSettlement;
  worktree?: DaemonConversationWorktreeMeta;
}

const leaseToWorktreeMeta = (lease: WorktreeLease): DaemonConversationWorktreeMeta => ({
  gitRoot: lease.gitRoot,
  path: lease.path,
  cwd: lease.cwd,
  branch: lease.branch,
  ...(lease.baseRef ? { baseRef: lease.baseRef } : {}),
  ...(lease.backend ? { backend: lease.backend } : {}),
  ...(lease.ovnfsName ? { ovnfsName: lease.ovnfsName } : {}),
});

const gitToplevel = (cwd: string): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFileCb("git", ["rev-parse", "--show-toplevel"], { cwd }, (error, stdout) => {
      const root = error ? "" : String(stdout).trim();
      if (!root) return resolve(undefined);
      // WorktreeManager canonicalizes lease.gitRoot with realpath; compare like with like.
      try {
        resolve(fs.realpathSync(root));
      } catch {
        resolve(root);
      }
    });
  });

const gitRefExists = (cwd: string, ref: string): Promise<boolean> =>
  new Promise((resolve) => {
    execFileCb("git", ["show-ref", "--verify", "--quiet", ref], { cwd }, (error) => resolve(!error));
  });

/** Only internal server code may set per-conversation shard sandbox mode. */
const stripUntrustedConversationFields = <T extends Record<string, unknown>>(params: T): T => {
  if (!Object.hasOwn(params, "bashSandbox")) return params;
  const { bashSandbox: _ignored, ...rest } = params;
  return rest as T;
};

const INTERNAL_HEALER_PAYLOAD_KEYS = new Set([
  "origin",
  "healDepth",
  "healTargetKey",
  "healTargetConversationId",
  "triggerSource",
]);

const stripInternalHealerKeys = <T extends object>(obj: T): T => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!INTERNAL_HEALER_PAYLOAD_KEYS.has(key)) {
      Object.defineProperty(cleaned, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return cleaned as T;
};

const sanitizeExternalScheduleParams = (
  rawParams: DaemonFactoryScheduleUpsertParams,
  knownSkillPacks?: ReadonlySet<string>,
): DaemonFactoryScheduleUpsertParams => {
  const strippedTop = sanitizePipelineFields(
    stripInternalHealerKeys(rawParams) as unknown as Record<string, unknown>,
  );
  const hasTopSkills = Object.hasOwn(strippedTop, "skills") && strippedTop.skills !== undefined;
  const topSkills = hasTopSkills ? sanitizeFactorySkillsInput(strippedTop.skills, "schedule.skills") : undefined;
  delete strippedTop.skills;
  const cleanTop = strippedTop as unknown as DaemonFactoryScheduleUpsertParams;

  const payload = rawParams.payload;
  let cleanPayload =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? sanitizePipelineFields(stripInternalHealerKeys(payload))
      : payload;

  if (cleanPayload && typeof cleanPayload === "object" && !Array.isArray(cleanPayload)) {
    const hasPayloadSkills = Object.hasOwn(cleanPayload, "skills") && cleanPayload.skills !== undefined;
    const payloadSkills = hasPayloadSkills
      ? sanitizeFactorySkillsInput(cleanPayload.skills, "schedule.payload.skills")
      : undefined;
    if (hasTopSkills && hasPayloadSkills) {
      throw new Error("factory schedule cannot specify both skills and payload.skills");
    }
    if (hasTopSkills) {
      cleanPayload = { ...cleanPayload, skills: topSkills };
    } else if (hasPayloadSkills) {
      cleanPayload = { ...cleanPayload, skills: payloadSkills };
    }
    assertKnownSkillPack(cleanPayload.skills, knownSkillPacks, "schedule.skills");
  } else if (hasTopSkills) {
    assertKnownSkillPack(topSkills, knownSkillPacks, "schedule.skills");
    cleanPayload = { skills: topSkills };
  }

  return {
    ...cleanTop,
    ...(cleanPayload !== undefined ? { payload: cleanPayload } : {}),
  };
};

const statSizeOrZero = (filePath: string): number => {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
};

const extractRpcMergeOptions = (
  p: Record<string, unknown>,
): {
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
} => {
  if (
    p.strategy !== undefined &&
    p.strategy !== "ff-only" &&
    p.strategy !== "merge" &&
    p.strategy !== "squash"
  ) {
    throw new Error(`Invalid worktree merge strategy: ${String(p.strategy)}`);
  }
  const verify = sanitizeVerifyInput(p.verify);
  return {
    ...(p.strategy !== undefined ? { strategy: p.strategy } : {}),
    ...(typeof p.commitMessage === "string" ? { commitMessage: p.commitMessage } : {}),
    ...(typeof p.dryRun === "boolean" ? { dryRun: p.dryRun } : {}),
    ...(typeof p.cleanup === "boolean" ? { cleanup: p.cleanup } : {}),
    ...(typeof p.deleteBranch === "boolean" ? { deleteBranch: p.deleteBranch } : {}),
    ...(typeof p.autoCommit === "boolean" ? { autoCommit: p.autoCommit } : {}),
    ...(typeof p.parkOnDirtyParent === "boolean" ? { parkOnDirtyParent: p.parkOnDirtyParent } : {}),
    ...(verify !== undefined ? { verify } : {}),
    ...(typeof p.onlyWhenBaseMoved === "boolean" ? { onlyWhenBaseMoved: p.onlyWhenBaseMoved } : {}),
    ...(typeof p.autoRebase === "boolean" ? { autoRebase: p.autoRebase } : {}),
  };
};

const mergeAgentUsage = (base: AgentUsage | undefined, next: AgentUsage | undefined): AgentUsage | undefined => {
  if (!base) return next;
  if (!next) return base;
  return {
    input: base.input + next.input,
    output: base.output + next.output,
    cacheRead: base.cacheRead + next.cacheRead,
    cacheWrite: base.cacheWrite + next.cacheWrite,
    cost: base.cost + next.cost,
  };
};

const processAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readJson = <T>(filePath: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
};

const measurePathBytes = (targetPath: string): number => {
  try {
    const stat = fs.lstatSync(targetPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return stat.size;
    let total = 0;
    for (const entry of fs.readdirSync(targetPath)) {
      total += measurePathBytes(path.join(targetPath, entry));
    }
    return total;
  } catch {
    return 0;
  }
};

interface ExternalAgentEntry {
  manager: AgentManager;
  parentId: string;
  rootId: string;
  summary: DaemonConversationSummary;
  settled: boolean;
  lastResult?: AgentRunResult;
}

const VALID_EXTERNAL_THINKING = new Set<FabricThinking>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function resolveDaemonWorkerPaths(fromUrl: string): { workerPath?: string; fabricExtensionPath?: string } {
  const fromPath = fileURLToPath(fromUrl);
  let dir = path.dirname(fromPath);
  for (let i = 0; i < 4; i++) {
    const workerJs = path.join(dir, "worker.js");
    const indexJs = path.join(dir, "index.js");
    if (fs.existsSync(workerJs)) {
      return {
        workerPath: workerJs,
        ...(fs.existsSync(indexJs) ? { fabricExtensionPath: indexJs } : {}),
      };
    }
    const distWorkerJs = path.join(dir, "dist", "worker.js");
    const distIndexJs = path.join(dir, "dist", "index.js");
    if (fs.existsSync(distWorkerJs)) {
      return {
        workerPath: distWorkerJs,
        ...(fs.existsSync(distIndexJs) ? { fabricExtensionPath: distIndexJs } : {}),
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {};
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const optionalBool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

function extractExternalWritePolicy(
  policy: DaemonConversationMeta["writePolicy"] | undefined,
): Pick<AgentRunRequest, "readOnly" | "writableRoots" | "deniedReadRoots" | "shell"> {
  if (!policy) return {};
  return {
    readOnly: policy.readOnly,
    ...(policy.readOnly ? {} : { writableRoots: [...policy.writableRoots] }),
    ...(policy.deniedReadRoots?.length ? { deniedReadRoots: [...policy.deniedReadRoots] } : {}),
    shell: policy.shell,
  };
}

interface ExternalSkillsLaunch {
  systemPrompt?: string;
  childSkills: { catalog: string[]; noSkills?: boolean };
}

function buildExternalAgentRequest(
  parentMeta: DaemonConversationMeta,
  targetCwd: string,
  request: Record<string, unknown>,
  task: string,
  requestedRunner?: string,
  writePolicy?: DaemonConversationMeta["writePolicy"],
  externalSkills?: ExternalSkillsLaunch,
): AgentRunRequest {
  const result: AgentRunRequest = {
    task,
    cwd: targetCwd,
    ...extractExternalWritePolicy(writePolicy ?? parentMeta.writePolicy),
  };
  if (requestedRunner) result.runner = requestedRunner as FabricAgentRunner;
  if (parentMeta.scope) result.inheritedScope = parentMeta.scope;
  if (request.scope !== undefined) result.scope = request.scope as NonNullable<AgentRunRequest["scope"]>;
  if (externalSkills) {
    result.childSkills = {
      catalog: [...externalSkills.childSkills.catalog],
      ...(externalSkills.systemPrompt ? { preload: externalSkills.systemPrompt } : {}),
    };
  }
  const stringFields = ["name", "model", "worktreeSetup", "commitMessage", "persona", "runnerSessionId"] as const;
  for (const key of stringFields) {
    const val = nonEmptyString(request[key]);
    if (val !== undefined) result[key] = val;
  }
  const promptParts = [
    typeof request.systemPrompt === "string" && request.systemPrompt.trim() ? request.systemPrompt : undefined,
    typeof request.appendSystemPrompt === "string" && request.appendSystemPrompt.trim()
      ? request.appendSystemPrompt
      : undefined,
  ].filter((part): part is string => part !== undefined);
  if (promptParts.length > 0) result.systemPrompt = promptParts.join("\n\n");
  const timeoutMs = finiteNumber(request.timeoutMs);
  if (timeoutMs !== undefined) result.timeoutMs = timeoutMs;
  if (request.maxTurns !== undefined) {
    if (typeof request.maxTurns !== "number" || !Number.isInteger(request.maxTurns) || request.maxTurns < 1) {
      throw new Error("maxTurns must be a positive integer");
    }
    result.maxTurns = request.maxTurns;
  }
  const boolFields = ["recursive", "extensions", "worktree", "autoCommit", "persistSession"] as const;
  for (const key of boolFields) {
    const val = optionalBool(request[key]);
    if (val !== undefined) result[key] = val;
  }
  if (request.holdQuestions === true) result.holdQuestions = true;
  if (Array.isArray(request.tools)) {
    result.tools = request.tools.filter((t): t is string => typeof t === "string");
  }
  if (typeof request.thinking === "string" && VALID_EXTERNAL_THINKING.has(request.thinking as FabricThinking)) {
    result.thinking = request.thinking as FabricThinking;
  }
  if (typeof request.schema === "object" && request.schema !== null && !Array.isArray(request.schema)) {
    result.schema = request.schema as Record<string, unknown>;
  }
  const sanitizedVerify = sanitizeVerifyInput(request.verify);
  if (sanitizedVerify !== undefined) result.verify = sanitizedVerify;
  const sanitizedAutoMerge = sanitizeAutoMergeInput(request.autoMerge);
  if (sanitizedAutoMerge !== undefined) result.autoMerge = sanitizedAutoMerge;
  return result;
}

function externalStatusToDaemonStatus(status: AgentRunResult["status"]): DaemonConversationSummary["status"] {
  if (status === "completed") return "idle";
  if (status === "stopped") return "stopped";
  return "failed";
}

function wrapLocalShard(shard: DaemonShard): ShardHandle {
  return {
    shardId: shard.shardId,
    inProcess: true,
    status: async () => ({ ...shard.status(), inProcess: true }),
    listModels: async (refresh) => shard.listModels(refresh),
    defaultModelRef: async () => shard.defaultModelRef(),
    listCommands: async () => shard.listCommands(),
    runCommand: (id, name, args) => shard.runCommand(id, name, args),
    listShortcuts: async () => shard.listShortcuts(),
    runShortcut: (id, shortcut) => shard.runShortcut(id, shortcut),
    listResources: async () => shard.listResources(),
    hasMarkdownTransformers: async () => shard.hasMarkdownTransformers(),
    transformMarkdown: (params) => shard.transformMarkdown(params),
    beforeSwitch: (params) => shard.beforeSwitch(params),
    setInteractiveUi: async (conversationId, active) => {
      shard.setInteractiveUi(conversationId, active);
    },
    routeChildQuestion: (conversationId, request, options) => shard.routeChildQuestion(conversationId, request, options),
    syncUiClientState: (params) => shard.syncUiClientState(params),
    createConversation: (params) => shard.createConversation(params),
    getConversation: (id) => shard.getConversationSummary(id),
    submit: (params) => shard.submit(params),
    continueConversation: (id) => shard.continueConversation(id),
    abort: (id) => shard.abort(id),
    configure: (params) => shard.configure(params),
    deleteConversation: (id) => shard.deleteConversation(id),
    compact: (id, instructions) => shard.compact(id, instructions),
    fork: (id, entryId, newId, name) => shard.fork(id, entryId, newId, name),
    entries: (params) => shard.entries(params),
    watch: (subId, params, cbs) => shard.watch(subId, params, cbs),
    unwatch: (subId) => shard.unwatch(subId),
    answerApproval: (params) => shard.answerApproval(params),
    execBash: (params) => shard.execBash(params),
    close: () => shard.close(),
  };
}

/**
 * Spawn one forked Node 24 shard child process communicating over Node IPC.
 */
async function spawnRemoteShard(options: {
  shardId: number;
  dbPath: string;
  agentDir: string;
  contextRetentionMs: number;
  documentRetentionMs: number;
  bridgePiExtensions?: boolean;
  loadPiExtensions?: boolean;
  piExtensionPaths?: readonly string[];
  durableExtensionPaths?: readonly string[];
  bashSandbox?: DaemonBashSandboxMode;
  defaultHashline?: boolean;
  modelAliases?: FabricModelAliases;
  bridge: DaemonShardCoordinatorBridge;
  onExit?: (reason: string) => void;
}): Promise<ShardHandle> {
  const entry = resolveDaemonEntry("shard-bootstrap", import.meta.url);
  const args = [
    "--shard-id", String(options.shardId),
    "--db-path", options.dbPath,
    "--agent-dir", options.agentDir,
    "--context-retention-ms", String(options.contextRetentionMs),
    "--document-retention-ms", String(options.documentRetentionMs),
  ];
  if (options.bridgePiExtensions !== undefined) {
    args.push("--bridge-pi-extensions", String(options.bridgePiExtensions));
  }
  if (options.loadPiExtensions !== undefined) {
    args.push("--load-pi-extensions", String(options.loadPiExtensions));
  }
  for (const p of options.piExtensionPaths ?? []) {
    args.push("--pi-extension-path", p);
  }
  for (const p of options.durableExtensionPaths ?? []) {
    args.push("--durable-extension-path", p);
  }
  if (options.bashSandbox !== undefined) args.push(SHARD_BASH_SANDBOX_FLAG, options.bashSandbox);
  if (options.defaultHashline !== undefined) args.push(SHARD_DEFAULT_HASHLINE_FLAG, String(options.defaultHashline));
  if (options.modelAliases && Object.keys(options.modelAliases).length > 0) {
    args.push(SHARD_MODEL_ALIASES_FLAG, JSON.stringify(options.modelAliases));
  }
  const child: ChildProcess = fork(entry, args, {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    execArgv: import.meta.url.endsWith(".ts") ? process.execArgv : [],
  });

  let nextRpcId = 1;
  const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const watchCallbacks = new Map<string, DaemonWatchCallbacks>();
  const shardPrompts = new Set<string>();
  const childQuestionDecisions = new Map<string, (decisionId: string) => void>();
  let stderrTail = "";
  let started = false;
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stderrTail = `${stderrTail}${text}`.slice(-4_000);
    if (started) process.stderr.write(text);
  });

  const callRpc = <T>(method: string, params?: unknown): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (!child.connected) {
        reject(new Error(`Shard ${options.shardId} IPC channel is closed`));
        return;
      }
      const id = nextRpcId++;
      pendingRpc.set(id, { resolve: resolve as (v: unknown) => void, reject });
      child.send({ type: "rpc", id, method, params });
    });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Shard ${options.shardId} startup timed out: ${stderrTail}`));
    }, 30_000);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(new Error(`Shard ${options.shardId} exited before ready (${signal ?? code}): ${stderrTail}`));
    };
    const onMessage = (raw: unknown) => {
      const msg = raw as { type?: string; shardId?: number };
      if (msg?.type === "ready") {
        started = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        child.off("message", onMessage);
        resolve();
      }
    };
    child.once("exit", onExit);
    child.on("message", onMessage);
  });

  child.on("message", (raw: unknown) => {
    const msg = raw as Record<string, unknown>;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "rpc_res") {
      const pending = pendingRpc.get(Number(msg.id));
      if (!pending) return;
      pendingRpc.delete(Number(msg.id));
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(String(msg.error ?? "Shard RPC failed")));
      return;
    }
    if (msg.type === "bridge_req") {
      const id = Number(msg.id);
      const method = String(msg.method);
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const handleBridge = async (): Promise<unknown> => {
        switch (method) {
          case "spawnAgent":
            return options.bridge.spawnAgent(p.parentMeta as DaemonConversationMeta, p.request as Record<string, unknown>);
          case "waitAgent":
            return options.bridge.waitAgent(String(p.id), typeof p.timeoutMs === "number" ? p.timeoutMs : undefined);
          case "listAgents":
            return options.bridge.listAgents(typeof p.parentId === "string" ? p.parentId : undefined);
          case "steerAgent":
            await options.bridge.steerAgent(String(p.id), String(p.message));
            return { ok: true };
          case "followUpAgent":
            await options.bridge.followUpAgent(String(p.id), String(p.message));
            return { ok: true };
          case "stopAgent":
            await options.bridge.stopAgent(String(p.id));
            return { ok: true };
          case "diffAgent":
            return options.bridge.diffAgent?.(String(p.id), {
              ...(typeof p.maxChars === "number" ? { maxChars: p.maxChars } : {}),
              ...(Array.isArray(p.files) ? { files: p.files.filter((f): f is string => typeof f === "string") } : {}),
            });
          case "mergeAgent":
            return options.bridge.mergeAgent?.(String(p.id), extractRpcMergeOptions(p));
          case "cleanupAgentWorktree":
            return options.bridge.cleanupAgentWorktree?.(String(p.id), p.deleteBranch === true);
          case "factoryStatus":
            return options.bridge.factoryStatus?.();
          case "factoryEnqueueJob":
            return options.bridge.factoryEnqueueJob?.(
              p as unknown as DaemonFactoryEnqueueParams & {
                callerConversationId?: string;
                callerActorId?: string;
                originActorId?: string;
                hopDepth?: number;
              },
            );
          case "factoryGetJob":
            return options.bridge.factoryGetJob?.(String(p.id));
          case "factoryListJobs":
            return options.bridge.factoryListJobs?.(p as DaemonFactoryJobsFilter);
          case "factoryRetryJob": {
            const retryOpts = {
              ...(p.cascade === true ? { cascade: true } : {}),
              ...(typeof p.callerConversationId === "string" ? { callerConversationId: p.callerConversationId } : {}),
              ...(typeof p.callerActorId === "string" ? { callerActorId: p.callerActorId } : {}),
              ...(typeof p.originActorId === "string" ? { originActorId: p.originActorId } : {}),
              ...(typeof p.hopDepth === "number" && Number.isFinite(p.hopDepth) ? { hopDepth: p.hopDepth } : {}),
            };
            return options.bridge.factoryRetryJob?.(
              String(p.id),
              Object.keys(retryOpts).length > 0 ? retryOpts : undefined,
            );
          }
          case "factoryCancelJob":
            return options.bridge.factoryCancelJob?.(String(p.id));
          case "factoryDiffJob":
            return options.bridge.factoryDiffJob?.(String(p.id), {
              ...(typeof p.maxChars === "number" ? { maxChars: p.maxChars } : {}),
              ...(Array.isArray(p.files) ? { files: p.files.filter((f): f is string => typeof f === "string") } : {}),
            });
          case "factoryMergeJob":
            return options.bridge.factoryMergeJob?.(String(p.id), extractRpcMergeOptions(p));
          case "factoryUpsertSchedule":
            return options.bridge.factoryUpsertSchedule?.(p as unknown as DaemonFactoryScheduleUpsertParams);
          case "factoryListSchedules":
            return options.bridge.factoryListSchedules?.();
          case "factoryDeleteSchedule":
            return options.bridge.factoryDeleteSchedule?.(String(p.id));
          case "factoryUpsertActor":
            return options.bridge.factoryUpsertActor?.(p as unknown as DaemonFactoryActorUpsertParams);
          case "factoryListActors":
            return options.bridge.factoryListActors?.(typeof p.cwd === "string" ? p.cwd : undefined);
          case "factoryDeleteActor":
            return options.bridge.factoryDeleteActor?.(
              String(p.idOrName),
              typeof p.cwd === "string" ? p.cwd : undefined,
            );
          case "factoryAskActor":
            return options.bridge.factoryAskActor?.(
              String(p.idOrName),
              String(p.message),
              p.data,
              typeof p.timeoutMs === "number" ? p.timeoutMs : undefined,
              typeof p.cwd === "string" ? p.cwd : undefined,
              p.originContext && typeof p.originContext === "object"
                ? (p.originContext as {
                    callerConversationId?: string;
                    callerActorId?: string;
                    originActorId?: string;
                    hopDepth?: number;
                  })
                : undefined,
            );
          case "factoryTellActor":
            return options.bridge.factoryTellActor?.(
              String(p.idOrName),
              String(p.message),
              p.data,
              typeof p.cwd === "string" ? p.cwd : undefined,
              p.originContext && typeof p.originContext === "object"
                ? (p.originContext as {
                    callerConversationId?: string;
                    callerActorId?: string;
                    originActorId?: string;
                    hopDepth?: number;
                  })
                : undefined,
            );
          case "factoryListEvents":
            return options.bridge.factoryListEvents?.(p as DaemonFactoryEventsFilter);
          case "requestUiPrompt": {
            const requestId = typeof p.requestId === "string" ? p.requestId : `uip-${randomUUID()}`;
            shardPrompts.add(requestId);
            return options.bridge.requestUiPrompt(
              String(p.conversationId),
              p.prompt as Omit<DaemonUiPromptRequest, "requestId" | "conversationId" | "requestedAt">,
              requestId,
            ).finally(() => shardPrompts.delete(requestId));
          }
          default:
            throw new Error(`Unknown bridge method: ${method}`);
        }
      };
      void handleBridge().then(
        (result) => child.connected && child.send({ type: "bridge_res", id, ok: true, result }),
        (error) => child.connected && child.send({ type: "bridge_res", id, ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    if (msg.type === "event") {
      const ev = msg.event as Record<string, unknown>;
      switch (ev.kind) {
        case "conversation_updated":
          options.bridge.onConversationUpdated(ev.summary as DaemonConversationSummary);
          break;
        case "approval_requested":
          options.bridge.onApprovalRequested(ev.approval as DaemonPendingApproval);
          break;
        case "ui_effect":
          options.bridge.onUiEffect(String(ev.conversationId), ev.effect as DaemonUiEffect);
          break;
        case "submission_settled":
          options.bridge.onSubmissionSettled(ev as unknown as SettlementResult);
          break;
        case "cancel_ui_prompt":
          if (shardPrompts.has(String(ev.requestId))) options.bridge.cancelUiPrompt?.(String(ev.requestId));
          break;
        case "child_question_decision":
          childQuestionDecisions.get(String(ev.questionId))?.(String(ev.decisionId));
          break;
        case "watch_snapshot":
          watchCallbacks.get(String(ev.subscriptionId))?.onSnapshot(ev.view as any);
          break;
        case "watch_delta":
          watchCallbacks.get(String(ev.subscriptionId))?.onDelta(ev.ops as unknown[], ev.retired === true);
          break;
        case "decision_changed":
          options.bridge.onDecisionChanged?.(
            ev as unknown as { change: DecisionChange; record: DecisionRecord; cwd: string; meshRoot: string },
          );
          break;
        case "watch_end": {
          const subId = String(ev.subscriptionId);
          const cb = watchCallbacks.get(subId);
          watchCallbacks.delete(subId);
          cb?.onEnd(String(ev.reason), typeof ev.error === "string" ? ev.error : undefined);
          break;
        }
      }
    }
  });

  child.on("exit", (code, signal) => {
    const detail = signal ?? (code !== null ? `code ${code}` : "unknown");
    const reason = `Shard ${options.shardId} exited (${detail})`;
    for (const id of shardPrompts) options.bridge.cancelUiPrompt?.(id);
    shardPrompts.clear();
    options.onExit?.(reason);
    for (const [, pending] of pendingRpc) {
      pending.reject(new Error(reason));
    }
    pendingRpc.clear();
    for (const [subId, cb] of watchCallbacks) {
      watchCallbacks.delete(subId);
      cb.onEnd("shard_exited", reason);
    }
  });

  return {
    shardId: options.shardId,
    inProcess: false,
    status: () => callRpc<DaemonShardStatus>("status"),
    listModels: (refresh) => callRpc<DaemonModelSummary[]>("models.list", { refresh }),
    defaultModelRef: () => callRpc<string | undefined>("models.default"),
    listCommands: () => callRpc<DaemonCommandInfo[]>("commands.list"),
    runCommand: (conversationId, name, args) =>
      callRpc<{ handled: boolean; output?: string }>("conversation.command", { conversationId, name, args }),
    listShortcuts: () => callRpc<DaemonShortcutInfo[]>("shortcuts.list"),
    runShortcut: (conversationId, shortcut) =>
      callRpc<{ handled: boolean; output?: string }>("conversation.shortcut", { conversationId, shortcut }),
    listResources: () => callRpc<DaemonDiscoveredResources>("resources.list"),
    hasMarkdownTransformers: async () => (await callRpc<{ hasTransformers: boolean }>("markdown.capabilities")).hasTransformers,
    transformMarkdown: async (params) => (await callRpc<{ markdown: string }>("conversation.transformMarkdown", params)).markdown,
    beforeSwitch: (params) => callRpc<{ cancel: boolean }>("conversation.beforeSwitch", params),
    setInteractiveUi: async (conversationId, active) => {
      await callRpc("conversation.setInteractiveUi", { conversationId, active });
    },
    routeChildQuestion: async (conversationId, request, options) => {
      if (request.signal.aborted) return { cancelled: true };
      const questionId = randomUUID();
      const cancel = () => {
        const withdrawn = request.signal.reason instanceof Error && request.signal.reason.name === "ChildQuestionWithdrawnError";
        void callRpc("conversation.childQuestionCancel", { questionId, withdrawn }).catch(() => undefined);
      };
      childQuestionDecisions.set(questionId, request.onDecision);
      request.signal.addEventListener("abort", cancel, { once: true });
      try {
        return await callRpc<AgentChildQuestionResponse | undefined>("conversation.childQuestion", {
          questionId,
          conversationId,
          request: {
            runId: request.runId,
            name: request.name,
            ...(request.actorId !== undefined ? { actorId: request.actorId } : {}),
            ...(request.childSessionId !== undefined ? { childSessionId: request.childSessionId } : {}),
            question: request.question,
            ...(request.hold ? { hold: true } : {}),
          },
          questionRenderers: options.questionRenderers === true,
        }) ?? undefined;
      } finally {
        request.signal.removeEventListener("abort", cancel);
        childQuestionDecisions.delete(questionId);
      }
    },
    syncUiClientState: async (params) => {
      await callRpc("conversation.syncUiState", params);
    },
    createConversation: (params) => callRpc<DaemonConversationSummary>("conversation.create", params),
    getConversation: (id) => callRpc<DaemonConversationSummary>("conversation.get", { conversationId: id }),
    submit: (params) => callRpc("conversation.submit", params),
    continueConversation: (id) => callRpc("conversation.continue", { conversationId: id }),
    abort: async (id) => { await callRpc("conversation.abort", { conversationId: id }); },
    configure: (params) => callRpc("conversation.configure", params),
    deleteConversation: (id) => callRpc<{ deleted: boolean }>("conversation.delete", { conversationId: id }),
    compact: (id, instructions) => callRpc("conversation.compact", { conversationId: id, instructions }),
    fork: (id, entryId, newId, name) => callRpc("conversation.fork", { conversationId: id, entryId, newId, name }),
    entries: (params) => callRpc("conversation.entries", params),
    watch: async (subscriptionId, params, callbacks) => {
      watchCallbacks.set(subscriptionId, callbacks);
      try {
        await callRpc("conversation.watch", { subscriptionId, ...params });
      } catch (error) {
        watchCallbacks.delete(subscriptionId);
        throw error;
      }
    },
    unwatch: async (subscriptionId) => {
      watchCallbacks.delete(subscriptionId);
      await callRpc("conversation.unwatch", { subscriptionId }).catch(() => undefined);
    },
    answerApproval: async (params) => (await callRpc<{ result: string }>("conversation.answerApproval", params)).result,
    execBash: (params) => callRpc("bash.exec", params),
    close: async () => {
      if (child.connected) {
        await callRpc("close").catch(() => undefined);
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const forceTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
            resolve();
          }, 2_000);
          forceTimer.unref();
          child.once("exit", () => {
            clearTimeout(forceTimer);
            resolve();
          });
        });
      }
    },
  };
}

const isLiveUnixSocket = (socketPath: string): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    let settled = false;
    const finish = (live: boolean): void => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(live);
    };
    probe.setTimeout(500, () => finish(true));
    probe.once("connect", () => finish(true));
    probe.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
    });
  });

const LEGACY_RUNTIME_PREFIX_RE = /^(pf-[^-]+-[0-9a-f]{8}-)[0-9a-f]+$/;
const STATE_OWNER_SHUTDOWN_POLL_MS = 50;
const STATE_OWNER_SHUTDOWN_TIMEOUT_MS = 5_000;
const STATE_OWNER_IPC_TIMEOUT_MS = 2_000;
const STATE_OWNER_LOCK_TIMEOUT_MS = 12_000;
const STATE_OWNER_LOCK_STALE_MS = 15_000;

const isOwnerAlive = async (owner: DaemonOwnerRecord): Promise<boolean> => {
  if (owner.pid === process.pid) {
    return isLiveUnixSocket(owner.socketPath);
  }
  return recordOwnerLiveness(owner, { legacyAlive: processAlive }) !== "dead";
};

const findConflictingStateOwner = async (
  paths: DaemonPaths,
): Promise<{ owner: DaemonOwnerRecord; ownerFile: string } | undefined> => {
  const direct = readJson<DaemonOwnerRecord>(paths.stateOwnerPath);
  if (direct?.format === DAEMON_OWNER_FORMAT && (await isOwnerAlive(direct))) {
    return { owner: direct, ownerFile: paths.stateOwnerPath };
  }

  const runtimeName = path.basename(paths.runtimeDir);
  const match = LEGACY_RUNTIME_PREFIX_RE.exec(runtimeName);
  if (!match) return undefined;

  const runtimeParent = path.dirname(paths.runtimeDir);
  const prefix = match[1]!;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(runtimeParent);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry === runtimeName || !entry.startsWith(prefix)) continue;
    const candidateFile = path.join(runtimeParent, entry, "owner.json");
    const rec = readJson<DaemonOwnerRecord>(candidateFile);
    if (
      rec?.format === DAEMON_OWNER_FORMAT &&
      typeof rec.stateDir === "string" &&
      path.resolve(rec.stateDir) === paths.stateDir &&
      (await isOwnerAlive(rec))
    ) {
      return { owner: rec, ownerFile: candidateFile };
    }
  }
  return undefined;
};

const sendIpcShutdown = (owner: DaemonOwnerRecord): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.createConnection(owner.socketPath);
    const decoder = new NdjsonDecoder();
    let settled = false;
    let helloSent = false;
    let shutdownSent = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(STATE_OWNER_IPC_TIMEOUT_MS, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("connect", () => {
      helloSent = true;
      socket.write(
        encodeWireMessage({
          type: "req",
          id: 1,
          method: "hello",
          params: {
            token: owner.token,
            protocolVersion: owner.protocolVersion ?? DAEMON_PROTOCOL_VERSION,
          },
        }),
      );
    });
    socket.on("data", (chunk) => {
      let messages: DaemonWireMessage[];
      try {
        messages = decoder.push(chunk);
      } catch {
        finish(false);
        return;
      }
      for (const msg of messages) {
        if (msg.type !== "res") continue;
        if (msg.id === 1 && helloSent && !shutdownSent) {
          if (!msg.ok) {
            finish(false);
            return;
          }
          shutdownSent = true;
          socket.write(encodeWireMessage({ type: "req", id: 2, method: "shutdown", params: {} }));
        } else if (msg.id === 2 && shutdownSent) {
          finish(msg.ok);
          return;
        }
      }
    });
    socket.once("close", () => finish(shutdownSent));
  });

const requestGracefulDaemonShutdown = async (
  owner: DaemonOwnerRecord,
  ownerFile: string,
): Promise<boolean> => {
  const ipcOk = await sendIpcShutdown(owner);
  if (
    !ipcOk &&
    owner.pid !== process.pid &&
    recordOwnerLiveness(owner, { legacyAlive: processAlive }) !== "dead"
  ) {
    try {
      process.kill(owner.pid, "SIGTERM");
    } catch {
      // Ignore races where the process already exited.
    }
  }
  const deadline = Date.now() + STATE_OWNER_SHUTDOWN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const stillAlive = await isOwnerAlive(owner);
    const ownerFileCurrent = readJson<DaemonOwnerRecord>(ownerFile);
    if (!stillAlive && ownerFileCurrent?.token !== owner.token) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, STATE_OWNER_SHUTDOWN_POLL_MS));
  }
  return !(await isOwnerAlive(owner)) && readJson<DaemonOwnerRecord>(ownerFile)?.token !== owner.token;
};

const isTerminalConversationStatus = (status: DaemonConversationSummary["status"]): boolean =>
  status === "completed" || status === "failed" || status === "stopped";

const parseNonNegInt = (raw: unknown): number | undefined => {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
};

type DaemonCodingPipelineDefaults = CodingPipelineDefaults & {
  defaultWorktree?: boolean;
  defaultAutoCommit?: boolean;
  defaultAutoMerge?: boolean;
  autoRebase?: boolean;
  verifySandbox?: VerifySandboxMode;
  verifyAllowNetwork?: boolean;
  verifyEnvAllowlist?: string[];
  protectTests?: VerifyOraclePolicy;
  protectedTestPatterns?: string[];
  verifyAfterMerge?: boolean;
};

/**
 * Shared sharded `pi-durable` daemon coordinator server.
 *
 * One user-scoped daemon serves every `pi` and `pi-fabric` CLI process on the
 * machine that shares the same installation build hash. Shard 0 runs in-process
 * for minimal 1-user overhead; shards 1..maxShards-1 spin up lazily as load grows.
 */
export class FabricDaemonServer {
  readonly paths: DaemonPaths;
  readonly token: string;
  readonly startedAt = Date.now();
  readonly maxShards: number;
  readonly shardSoftLimit: number;
  readonly idleExitMs: number;
  readonly maxConcurrentAgents: number;
  readonly maxAgentDepth: number;
  readonly budgetUsd: number;
  readonly #options: DaemonServerOptions;
  readonly #indexDb: DaemonIndexDb;
  readonly #factoryStore: DaemonFactoryStore;
  readonly #factoryEngine: DaemonFactoryEngine;
  readonly #server: net.Server;
  readonly #shards = new Map<number, ShardHandle>();
  readonly #openingShards = new Map<number, Promise<ShardHandle>>();
  readonly #inFlightCreatesByShard = new Map<number, number>();
  readonly #inFlightCreatesById = new Map<string, Promise<DaemonConversationSummary>>();
  readonly #clients = new Set<ClientConnection>();
  readonly #waiters = new Map<string, Set<(result: SettlementResult) => void>>();
  readonly #lastSettlement = new Map<string, SettlementResult>();
  readonly #worktrees = new WorktreeManager();
  readonly #pipelineActive = new Set<string>();
  readonly #pipelineAborts = new Map<string, AbortController>();
  readonly #turnWaiters = new Map<string, Map<number, Set<(result: SettlementResult) => void>>>();
  readonly #earlyTurnSettlements = new Map<string, Map<number, SettlementResult>>();
  #codingPipelineDefaults: DaemonCodingPipelineDefaults = {};
  #worktreeDefaults: {
    root?: string;
    branch?: string;
    setup?: string;
    backend?: "auto" | "git" | "ovnfs";
  } = {};
  #shardRuntime: {
    modelAliases: FabricModelAliases;
    defaultHashline?: boolean;
    bashSandbox?: DaemonBashSandboxMode;
  } = { modelAliases: {} };
  #settlementsSincePrune = 0;
  #lastPruneAt = 0;
  readonly #pendingApprovals = new Map<string, DaemonPendingApproval>();
  readonly #pendingUiPrompts = new Map<string, PendingUiPromptEntry>();
  readonly #questionAborts = new Map<string, Set<AbortController>>();
  readonly #uiStateByConversation = new Map<string, DaemonUiStateSnapshot>();
  readonly #externalManagers = new Map<string, AgentManager>();
  readonly #headlessDecisionStores = new Map<string, DecisionStore>();
  readonly #externalAgents = new Map<string, ExternalAgentEntry>();
  readonly #deletedExternalResults = new Map<string, Awaited<ReturnType<DaemonShardCoordinatorBridge["waitAgent"]>>>();
  readonly #factoryWatchers = new Map<string, FactoryEventWatcher>();
  #unsubscribeFactoryEvents: (() => void) | undefined;
  readonly #decisionSweeper: DaemonDecisionSweeper;
  readonly #factoryHealer: DaemonFactoryHealer;
  readonly #autoGcLogMaxBytes: number;
  readonly #autoReloadOnBuildChange: boolean;
  readonly #factoryDefaultModel: string | undefined;
  readonly #skillPacks: Readonly<Record<string, FabricSkillPack>>;
  readonly #knownSkillPackNames: ReadonlySet<string>;
  readonly #factoryDefaultSkills: FabricSkillSelectionInput | undefined;
  readonly #factoryHealerSkills: FabricSkillSelectionInput | undefined;
  readonly #skillHomeDir: string;
  #cachedDiscoveredSkillPaths: string[] | undefined;
  readonly #actorSkillsCache = new Map<
    string,
    { systemPrompt?: string; childSkills: { catalog: string[]; noSkills?: boolean } } | undefined
  >();
  readonly #buildWatchIntervalMs: number;
  readonly #buildWatchPaths: readonly string[] | undefined;
  readonly #reloadDrainTimeoutMs: number;
  readonly #buildWatchMtimes = new Map<string, number | undefined>();
  #buildWatchTimer: NodeJS.Timeout | undefined;
  #reloadDrainTimer: NodeJS.Timeout | undefined;
  #reloadInProgress = false;
  readonly #projectPipelineCache = new Map<
    string,
    { mtimeMs: number | null; defaults: DaemonCodingPipelineDefaults }
  >();
  readonly #activeActorTurnByConv = new Map<string, { actorId: string; hopDepth: number }>();
  readonly #childActorHopByConv = new Map<string, { actorId: string; hopDepth: number }>();
  readonly #repoOpChains = new Map<string, Promise<void>>();
  #stopHeartbeat: (() => void) | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #idleState: VerifiedIdleState = { phase: "Running", clients: 0, activeRuns: 0, factoryPins: 0, idleSince: 0 };
  #closing = false;
  readonly #activeGcRuns = new Set<Promise<unknown>>();
  readonly #pipelineTasks = new Set<Promise<void>>();
  #ownsSocket = false;
  #closedPromise: Promise<void> | undefined;
  #desktopNotificationsEnabled = false;

  private constructor(
    paths: DaemonPaths,
    token: string,
    indexDb: DaemonIndexDb,
    factoryStore: DaemonFactoryStore,
    server: net.Server,
    options: DaemonServerOptions,
    factoryConfig?: FabricAgentConfig["factory"],
    skillsConfig?: FabricMainSkillsConfig,
  ) {
    this.paths = paths;
    this.token = token;
    this.#indexDb = indexDb;
    this.#factoryStore = factoryStore;
    this.#server = server;
    this.#options = options;
    this.maxShards = Math.max(1, Math.min(options.maxShards ?? DEFAULT_DAEMON_MAX_SHARDS, 32));
    this.shardSoftLimit = Math.max(1, options.shardSoftLimit ?? DEFAULT_DAEMON_SHARD_SOFT_LIMIT);
    this.idleExitMs = options.idleExitMs ?? DEFAULT_DAEMON_IDLE_EXIT_MS;
    this.maxConcurrentAgents = Math.max(0, Math.trunc(options.maxConcurrentAgents ?? 0));
    this.maxAgentDepth = Math.max(0, Math.trunc(options.maxAgentDepth ?? 4));
    this.budgetUsd = typeof options.budgetUsd === "number" && Number.isFinite(options.budgetUsd) && options.budgetUsd > 0
      ? options.budgetUsd
      : 0;
    const envDesktopNotify =
      process.env.PI_FABRIC_DESKTOP_NOTIFICATIONS === "1" ||
      process.env.PI_FABRIC_DESKTOP_NOTIFICATIONS?.toLowerCase() === "true";
    this.#desktopNotificationsEnabled = options.desktopNotifications ?? envDesktopNotify;
    const factoryDefaults = DEFAULT_FABRIC_CONFIG.agents.factory!;
    const maxRssMb =
      parseNonNegInt(options.factoryMaxRssMb) ??
      parseNonNegInt(process.env.PI_FABRIC_DAEMON_MAX_RSS_MB) ??
      parseNonNegInt(factoryConfig?.maxRssMb) ??
      factoryDefaults.maxRssMb ??
      4096;
    const autoGcIntervalMs =
      parseNonNegInt(options.factoryAutoGcIntervalMs) ??
      parseNonNegInt(factoryConfig?.autoGcIntervalMs) ??
      factoryDefaults.autoGcIntervalMs ??
      3_600_000;
    const autoGcOlderThanDays =
      parseNonNegInt(options.factoryAutoGcOlderThanDays) ??
      parseNonNegInt(factoryConfig?.autoGcOlderThanDays) ??
      factoryDefaults.autoGcOlderThanDays ??
      30;
    const autoGcPruneParkedWorktrees =
      options.factoryAutoGcPruneParkedWorktrees ??
      factoryConfig?.autoGcPruneParkedWorktrees ??
      factoryDefaults.autoGcPruneParkedWorktrees ??
      false;
    const autoGcPruneLegacyDirs =
      options.factoryAutoGcPruneLegacyDirs ??
      factoryConfig?.autoGcPruneLegacyDirs ??
      factoryDefaults.autoGcPruneLegacyDirs ??
      true;
    const autoGcPruneTerminalSessions =
      options.factoryAutoGcPruneTerminalSessions ??
      factoryConfig?.autoGcPruneTerminalSessions ??
      factoryDefaults.autoGcPruneTerminalSessions ??
      true;
    this.#autoGcLogMaxBytes =
      parseNonNegInt(options.factoryAutoGcLogMaxBytes) ??
      parseNonNegInt(factoryConfig?.autoGcLogMaxBytes) ??
      parseNonNegInt(factoryDefaults.autoGcLogMaxBytes) ??
      10 * 1024 * 1024;
    const decisionSweepIntervalMs =
      parseNonNegInt(options.factoryDecisionSweepIntervalMs) ??
      parseNonNegInt(factoryConfig?.decisionSweepIntervalMs) ??
      parseNonNegInt(factoryDefaults.decisionSweepIntervalMs) ??
      30_000;
    this.#factoryDefaultModel = factoryConfig?.defaultModel?.trim() || undefined;
    this.#skillPacks =
      options.skillPacks !== undefined
        ? { ...options.skillPacks }
        : skillsConfig?.packs
          ? { ...skillsConfig.packs }
          : {};
    this.#knownSkillPackNames = new Set(Object.keys(this.#skillPacks));
    this.#factoryDefaultSkills =
      options.factoryDefaultSkills !== undefined
        ? sanitizeFactorySkillsInput(options.factoryDefaultSkills, "factoryDefaultSkills")
        : factoryConfig?.defaultSkills;
    this.#factoryHealerSkills =
      options.factoryHealerSkills !== undefined
        ? sanitizeFactorySkillsInput(options.factoryHealerSkills, "factoryHealerSkills")
        : factoryConfig?.healerSkills;
    assertKnownSkillPack(this.#factoryDefaultSkills, this.#knownSkillPackNames, "agents.factory.defaultSkills");
    assertKnownSkillPack(this.#factoryHealerSkills, this.#knownSkillPackNames, "agents.factory.healerSkills");
    this.#skillHomeDir = options.skillHomeDir !== undefined ? options.skillHomeDir : os.homedir();
    this.#autoReloadOnBuildChange =
      options.factoryAutoReloadOnBuildChange ??
      factoryConfig?.autoReloadOnBuildChange ??
      factoryDefaults.autoReloadOnBuildChange ??
      false;
    this.#buildWatchIntervalMs =
      parseNonNegInt(options.factoryBuildWatchIntervalMs) ?? 15_000;
    this.#buildWatchPaths =
      options.factoryBuildWatchPaths && options.factoryBuildWatchPaths.length > 0
        ? options.factoryBuildWatchPaths.map((p) => path.resolve(p))
        : undefined;
    this.#reloadDrainTimeoutMs =
      parseNonNegInt(options.factoryReloadDrainTimeoutMs) ?? 5_000;
    const healerEnabled =
      options.factoryHealerEnabled ??
      factoryConfig?.healerEnabled ??
      factoryDefaults.healerEnabled ??
      true;
    const healerMaxDeterministicAttempts =
      parseNonNegInt(options.factoryHealerMaxDeterministicAttempts) ??
      parseNonNegInt(factoryConfig?.healerMaxDeterministicAttempts) ??
      parseNonNegInt(factoryDefaults.healerMaxDeterministicAttempts) ??
      3;
    const healerMaxLlmAttempts =
      parseNonNegInt(options.factoryHealerMaxLlmAttempts) ??
      parseNonNegInt(factoryConfig?.healerMaxLlmAttempts) ??
      parseNonNegInt(factoryDefaults.healerMaxLlmAttempts) ??
      1;
    const healerAllowLlm =
      options.factoryHealerAllowLlm ??
      factoryConfig?.healerAllowLlm ??
      factoryDefaults.healerAllowLlm ??
      false;

    this.#decisionSweeper = new DaemonDecisionSweeper({
      intervalMs: decisionSweepIntervalMs,
      onEvent: ({ change, cwd, record }) => {
        if (this.#closing) return;
        if (change === "raised") {
          this.#factoryEngine.emitExternalEvent({
            topic: "factory.decision.created",
            source: "server",
            cwd,
            payload: {
              id: record.id,
              title: record.title,
              kind: record.kind,
              status: record.status,
              holder: record.holder,
              cwd,
            },
          });
          return;
        }
        if (change === "expired") {
          this.#factoryEngine.emitExternalEvent({
            topic: "factory.decision.expired",
            source: "server",
            cwd,
            payload: {
              id: record.id,
              title: record.title,
              kind: record.kind,
              status: record.status,
              holder: record.holder,
              cwd,
            },
          });
          return;
        }
        if (change === "escalated") {
          this.#factoryEngine.emitExternalEvent({
            topic: "factory.decision.escalated",
            source: "server",
            cwd,
            payload: {
              id: record.id,
              title: record.title,
              kind: record.kind,
              status: record.status,
              holder: record.holder,
              hop: record.escalation?.hop ?? 0,
              cwd,
            },
          });
          if (record.holder === "user") {
            void this.#sendAlertNotification({
              title: "Factory decision escalated",
              body: `${record.title} (${record.id})`,
              category: "factory.decision_escalated",
              urgency: "critical",
              glyph: "󰀪",
            });
          }
        }
      },
    });
    this.#factoryEngine = new DaemonFactoryEngine({
      store: factoryStore,
      stateDir: paths.stateDir,
      maxConcurrent: options.factoryMaxConcurrent ?? 4,
      ...(factoryConfig ? { breakerPolicy: factoryConfig } : {}),
      runPromptJob: (job) => this.#runFactoryPromptJob(job),
      runActorTurn: (actor, job) => this.#runFactoryActorTurn(actor, job),
      deleteActorConversation: async (actorId) => {
        this.#evictActorSkillsCache(actorId);
        await this.deleteConversation(`actor:${actorId}`);
      },
      onPinsChanged: (pins) => {
        if (!this.#closing && pins !== this.#idleState.factoryPins) {
          this.#stepIdle({ type: "SetFactoryPins", pins });
        }
      },
      onJobSettled: (job) => {
        void this.#notifyFactoryJobSettled(job);
      },
      onBreakerTripped: (event) => {
        process.stderr.write(
          `[pi-fabric] factory circuit breaker tripped (${event.scopeKey}, ${event.action}): ${event.reason}\n`,
        );
        void this.#sendAlertNotification({
          title: "Factory circuit breaker tripped",
          body: `${event.scopeKey} (${event.action}): ${event.reason}`,
          category: "factory.breaker",
          urgency: "critical",
          glyph: "󰀪",
        });
      },
      countParkedWorktrees: () => this.#countParkedWorktrees(),
      maxRssBytes: maxRssMb > 0 ? maxRssMb * 1024 * 1024 : 0,
      measureRssBytes: () => this.#measureTotalRssBytes(),
      isClosing: () => this.#closing,
      isClaimPaused: () => this.#reloadInProgress,
      onRssBackpressureChanged: (event) => {
        const rssMb = (event.rssBytes / (1024 * 1024)).toFixed(1);
        const limitMb = (event.limitBytes / (1024 * 1024)).toFixed(1);
        if (event.active) {
          process.stderr.write(
            `[pi-fabric] factory RSS backpressure active (${rssMb} MiB >= ${limitMb} MiB): pausing new job claims\n`,
          );
          void this.#sendAlertNotification({
            title: "Factory RSS backpressure active",
            body: `Daemon RSS ${rssMb} MiB reached limit ${limitMb} MiB; pausing new job claims`,
            category: "factory.rss_backpressure",
            urgency: "critical",
            glyph: "󰀪",
          });
        } else {
          process.stderr.write(
            `[pi-fabric] factory RSS backpressure cleared (${rssMb} MiB < ${limitMb} MiB): resuming job claims\n`,
          );
        }
      },
      autoGcIntervalMs,
      runAutoGc: async () => {
        if (this.#closing) return;
        if (autoGcIntervalMs > 0 && Date.now() - this.startedAt < autoGcIntervalMs) {
          const maxRssBytes = maxRssMb > 0 ? maxRssMb * 1024 * 1024 : 0;
          if (maxRssBytes <= 0 || (await this.#measureTotalRssBytes()) < maxRssBytes) {
            return;
          }
        }
        if (this.#closing) return;
        await this.runGc({
          olderThanDays: autoGcOlderThanDays,
          pruneClosedBreakers: true,
          pruneParkedWorktrees: autoGcPruneParkedWorktrees,
          pruneLegacyDirs: autoGcPruneLegacyDirs,
          pruneTerminalSessions: autoGcPruneTerminalSessions,
          checkpointWal: true,
          rotateLog: true,
        });
      },
    });
    this.#factoryHealer = new DaemonFactoryHealer({
      store: factoryStore,
      enabled: healerEnabled,
      allowLlmHeal: healerAllowLlm,
      maxDeterministicAttempts: healerMaxDeterministicAttempts,
      maxLlmAttempts: healerMaxLlmAttempts,
      ...(options.factoryHealerBaseRetryDelayMs !== undefined
        ? { baseRetryDelayMs: options.factoryHealerBaseRetryDelayMs }
        : {}),
      isBreakerOpen: (scopeKey) => this.#factoryEngine.isBreakerOpen(scopeKey),
      mergeWorktree: async (params) => {
        if (params.jobId) {
          const job = this.#factoryStore.getJob(params.jobId);
          if (job) {
            const jobCwd = job.repoRoot ?? job.cwd;
            const { cpDefaults, verifyCfg, autoMergeCfg } = this.#resolveJobPipelinePolicy(
              job.payload,
              jobCwd,
              jobCwd,
            );
            const shouldVerifyAfterMerge =
              Boolean(verifyCfg) &&
              cpDefaults.verifyAfterMerge !== false &&
              autoMergeCfg?.verifyAfterMerge !== false;
            return this.factoryMergeJob(job.id, {
              ...(autoMergeCfg?.strategy ? { strategy: autoMergeCfg.strategy } : {}),
              cleanup: autoMergeCfg?.cleanup ?? true,
              deleteBranch: autoMergeCfg?.deleteBranch ?? false,
              parkOnDirtyParent: autoMergeCfg?.parkOnDirtyParent ?? cpDefaults.parkOnDirtyParent ?? true,
              autoRebase: params.autoRebase,
              ...(shouldVerifyAfterMerge && verifyCfg
                ? {
                    verify: {
                      command: verifyCfg.command,
                      maxFixRounds: verifyCfg.maxFixRounds,
                      timeoutMs: verifyCfg.timeoutMs,
                      maxOutputChars: verifyCfg.maxOutputChars,
                      sandbox: verifyCfg.sandbox,
                      allowNetwork: verifyCfg.allowNetwork,
                      ...(verifyCfg.envAllowlist ? { envAllowlist: verifyCfg.envAllowlist } : {}),
                    },
                    onlyWhenBaseMoved: true,
                  }
                : {}),
            });
          }
        }
        return this.mergeConversation(params.conversationId ?? "", {
          autoRebase: params.autoRebase,
          cleanup: true,
        });
      },
      retryJob: (jobId) => this.#factoryEngine.retryJob(jobId),
      enqueueHealJob: (params) => this.#factoryEngine.enqueueJob(params),
      raiseDecision: async ({ cwd, title, body, options: decOpts }) => {
        const { store } = this.#decisionSweeper.trackRoot(cwd);
        return store.raise({
          kind: "question",
          title,
          body,
          ...(decOpts ? { options: decOpts } : {}),
        });
      },
      cancelDecision: async ({ cwd, id }) => {
        const { store } = this.#decisionSweeper.trackRoot(cwd);
        await store
          .cancel(id, {
            answeredBy: "daemon:factory-healer",
            via: "factory.healer",
            answererKind: "agent",
          })
          .catch(() => undefined);
      },
      resolveWorktreeBranch: (conversationId) => this.#indexDb.get(conversationId)?.worktree?.branch,
      cleanupSupersededWorktree: async (conversationId) => {
        await this.cleanupConversationWorktree(conversationId, false);
      },
      healerSkills: () => this.#factoryHealerSkills,
      emitEvent: (input) => this.#factoryEngine.emitExternalEvent(input),
    });
    this.#unsubscribeFactoryEvents = this.#factoryEngine.onFactoryEvent((event) => {
      if (this.#closing) return;
      if (this.#factoryWatchers.size > 0) {
        for (const [subscriptionId, watcher] of [...this.#factoryWatchers]) {
          if (event.seq <= watcher.lastSentSeq) continue;
          if (!matchesFactoryTopics(watcher.topics, event.topic)) continue;
          watcher.lastSentSeq = event.seq;
          this.#send(watcher.client, {
            type: "event",
            subscriptionId,
            event: { kind: "factory_event", event },
          });
        }
      }
      queueMicrotask(() => {
        if (this.#closing) return;
        this.#factoryHealer.handleEvent(event);
      });
    });
  }

  static async start(options: DaemonServerOptions = {}): Promise<FabricDaemonServer> {
    const paths = resolveDaemonPaths(options);
    fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try { fs.chmodSync(paths.runtimeDir, 0o700); } catch {}
      try { fs.chmodSync(paths.stateDir, 0o700); } catch {}
    }

    const stateLockPath = path.join(paths.stateDir, "start.lock");
    const stateLockToken = `state-start-${process.pid}-${Date.now()}-${randomUUID()}`;
    const lockDeadline = Date.now() + STATE_OWNER_LOCK_TIMEOUT_MS;
    let stateLocked = false;
    while (Date.now() < lockDeadline) {
      reapStaleShortLock(stateLockPath, { staleMs: STATE_OWNER_LOCK_STALE_MS });
      if (tryAcquireShortLock(stateLockPath, formatShortLockOwner(stateLockToken))) {
        stateLocked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, STATE_OWNER_SHUTDOWN_POLL_MS));
    }
    if (!stateLocked) {
      throw new Error(`Timed out waiting for Fabric daemon stateDir startup lock at ${paths.stateDir}`);
    }

    try {
      const existingOwner = readJson<DaemonOwnerRecord>(paths.ownerPath);
      if (existingOwner && recordOwnerLiveness(existingOwner, { legacyAlive: processAlive }) !== "dead") {
        throw new Error(`Fabric daemon is already running (pid ${existingOwner.pid}, socket ${existingOwner.socketPath})`);
      }

      if (process.platform !== "win32" && fs.existsSync(paths.socketPath)) {
        if (await isLiveUnixSocket(paths.socketPath)) {
          throw new Error(`Fabric daemon is already running (socket ${paths.socketPath})`);
        }
        fs.rmSync(paths.socketPath, { force: true });
      }

      const conflictingState = await findConflictingStateOwner(paths);
      if (conflictingState) {
        const { owner: conflictingOwner, ownerFile } = conflictingState;
        if (conflictingOwner.buildHash === paths.buildHash) {
          throw new Error(
            `Fabric daemon is already running for stateDir ${paths.stateDir} (pid ${conflictingOwner.pid}, socket ${conflictingOwner.socketPath})`,
          );
        }
        const incomingManaged = Boolean(process.env.PI_FABRIC_DAEMON_MANAGED?.trim());
        const canSupersede =
          options.supersedeOlderBuild === true
            ? true
            : options.supersedeOlderBuild === false
              ? false
              : incomingManaged;
        if (!canSupersede) {
          throw new Error(
            `Another Fabric daemon (build ${conflictingOwner.buildHash}, pid ${conflictingOwner.pid}) already owns stateDir ${paths.stateDir}`,
          );
        }
        const released = await requestGracefulDaemonShutdown(conflictingOwner, ownerFile);
        if (!released) {
          throw new Error(
            `Timed out waiting for older Fabric daemon (build ${conflictingOwner.buildHash}, pid ${conflictingOwner.pid}) to release stateDir ${paths.stateDir}`,
          );
        }
      }

      const indexDb = await DaemonIndexDb.open(paths.indexDbPath);
      indexDb.reconcileStaleActive();
      let factoryStore: DaemonFactoryStore;
      try {
        factoryStore = await DaemonFactoryStore.open(path.join(paths.stateDir, "factory.sqlite"));
      } catch (error) {
        indexDb.close();
        throw error;
      }
      let startupConfig: ReturnType<typeof loadFabricConfigForScope> | undefined;
      try {
        startupConfig = loadFabricConfigForScope(
          { cwd: process.cwd(), agentDir: paths.agentDir, projectTrusted: false },
          "global",
        );
      } catch (error) {
        process.stderr.write(
          `[pi-fabric] daemon failed to load global config: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }

      const token = randomBytes(24).toString("hex");
      const server = net.createServer();
      let daemon: FabricDaemonServer;
      try {
        daemon = new FabricDaemonServer(
          paths,
          token,
          indexDb,
          factoryStore,
          server,
          options,
          startupConfig?.agents.factory,
          startupConfig?.skills,
        );
      } catch (error) {
        factoryStore.close();
        indexDb.close();
        throw error;
      }

      try {
        // Preload global agents.runnerModules so custom runners are available
        // inside the shared daemon without manual in-process registration.
        if (startupConfig) {
          try {
            if (startupConfig.agents.runnerModules?.length) {
              // Isolated: a broken runner module must not skip the config-derived defaults below.
              try {
                await loadRunnerModules(startupConfig.agents.runnerModules);
              } catch (error) {
                process.stderr.write(
                  `[pi-fabric] daemon failed to preload agents.runnerModules: ${error instanceof Error ? error.message : String(error)}\n`,
                );
              }
            }
            if (
              options.desktopNotifications === undefined &&
              process.env.PI_FABRIC_DESKTOP_NOTIFICATIONS === undefined &&
              startupConfig.agents.sharedDaemon?.desktopNotifications === true
            ) {
              daemon.#desktopNotificationsEnabled = true;
            }
            if (startupConfig.agents.codingPipeline) {
              const { defaultAutoRebase, ...restPipeline } = startupConfig.agents.codingPipeline;
              daemon.#codingPipelineDefaults = {
                ...restPipeline,
                ...(defaultAutoRebase !== undefined ? { autoRebase: defaultAutoRebase } : {}),
              };
            }
            {
              const bashSandbox = startupConfig.agents.sharedDaemon?.bashSandbox ?? startupConfig.agents.osSandbox;
              const aliases = startupConfig.models?.aliases;
              daemon.#shardRuntime = {
                modelAliases: aliases && typeof aliases === "object" ? { ...aliases } : {},
                ...(typeof startupConfig.executor?.hashline === "boolean"
                  ? { defaultHashline: startupConfig.executor.hashline }
                  : {}),
                ...(bashSandbox ? { bashSandbox } : {}),
              };
            }
            if (startupConfig.agents.worktree) {
              daemon.#worktreeDefaults = {
                ...(startupConfig.agents.worktree.root ? { root: startupConfig.agents.worktree.root } : {}),
                ...(startupConfig.agents.worktree.branch ? { branch: startupConfig.agents.worktree.branch } : {}),
                ...(startupConfig.agents.worktree.setup ? { setup: startupConfig.agents.worktree.setup } : {}),
                ...(startupConfig.agents.worktree.backend ? { backend: startupConfig.agents.worktree.backend } : {}),
              };
            }
          } catch (error) {
            process.stderr.write(
              `[pi-fabric] daemon failed to apply startup config: ${error instanceof Error ? error.message : String(error)}\n`,
            );
          }
        }

        // Open Shard 0 eagerly in-process so model resolution and first submit are instant.
        await daemon.#ensureShard(0);

        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(paths.socketPath, () => {
            server.off("error", reject);
            daemon.#ownsSocket = true;
            resolve();
          });
        });

        if (process.platform !== "win32") {
          try { fs.chmodSync(paths.socketPath, 0o600); } catch {}
        }

        server.on("connection", (socket) => daemon.#handleConnection(socket));

        const readyAt = Date.now();
        const managedEnv = process.env.PI_FABRIC_DAEMON_MANAGED?.trim();
        const ownerRecord: DaemonOwnerRecord = {
          format: DAEMON_OWNER_FORMAT,
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          pid: process.pid,
          token,
          socketPath: paths.socketPath,
          stateDir: paths.stateDir,
          buildHash: paths.buildHash,
          agentDir: paths.agentDir,
          maxShards: daemon.maxShards,
          startedAt: daemon.startedAt,
          readyAt,
          ...ownerHeartbeatFields(readyAt),
          ...(managedEnv ? { managed: managedEnv } : {}),
        };
        writeJsonAtomic(paths.ownerPath, ownerRecord, { space: 2 });
        writeJsonAtomic(paths.stateOwnerPath, ownerRecord, { space: 2 });

        daemon.#stopHeartbeat = startOwnerHeartbeat((heartbeatAt) => {
          for (const ownerFile of [paths.ownerPath, paths.stateOwnerPath]) {
            const current = readJson<DaemonOwnerRecord>(ownerFile);
            if (current?.token === token) {
              writeJsonAtomic(ownerFile, { ...current, heartbeatAt }, { space: 2 });
            }
          }
        });

        if (daemon.idleExitMs > 0) {
          const pollMs = Math.min(5_000, Math.max(100, daemon.idleExitMs));
          daemon.#idleTimer = setInterval(() => void daemon.#checkIdle(), pollMs);
          daemon.#idleTimer.unref();
        }

        daemon.#decisionSweeper.start();
        for (const repo of daemon.#factoryStore.listRepos()) {
          if (!repo.enabled) continue;
          try {
            await daemon.#syncWatchedRepoIfEnabled(repo.repoRoot);
          } catch (error) {
            process.stderr.write(
              `[pi-fabric] factory repo sync failed (${repo.repoRoot}): ${error instanceof Error ? error.message : String(error)}\n`,
            );
          }
        }
        await daemon.#pruneStaleMergeTrials().catch(() => 0);
        daemon.#factoryEngine.start();
        if (daemon.#autoReloadOnBuildChange) {
          daemon.#startBuildWatch();
        }

        return daemon;
      } catch (error) {
        await daemon.close().catch(() => undefined);
        throw error;
      }
    } finally {
      releaseShortLock(stateLockPath, stateLockToken);
    }
  }

  async #pruneStaleMergeTrials(): Promise<number> {
    const roots = new Set<string>();
    for (const item of this.#indexDb.listWithWorktrees()) {
      if (item.worktree?.gitRoot) roots.add(item.worktree.gitRoot);
    }
    for (const repo of this.#factoryStore.listRepos()) {
      if (repo.enabled) roots.add(repo.repoRoot);
    }
    const cwds = new Set<string>();
    for (const job of this.#factoryStore.listJobs({})) {
      if (job.cwd) cwds.add(job.cwd);
    }
    for (const cwd of cwds) {
      const root = await gitToplevel(cwd);
      if (root) roots.add(root);
    }
    if (roots.size === 0) return 0;
    const res = await this.#worktrees.pruneStaleMergeTrialWorktrees([...roots]);
    return res.removedDirs;
  }

  #resolveCodingPipelineDefaultsForCwd(cwd?: string): DaemonCodingPipelineDefaults {
    if (!cwd || !cwd.trim()) return this.#codingPipelineDefaults;
    const matchedRepo = this.#factoryStore.findEnabledRepoForCwd(cwd);
    if (!matchedRepo) return this.#codingPipelineDefaults;

    const manifestPath = path.join(matchedRepo.repoRoot, ".pi", "fabric.json");
    let mtimeMs: number | null = null;
    try {
      mtimeMs = fs.statSync(manifestPath).mtimeMs;
    } catch {
      mtimeMs = null;
    }
    const cached = this.#projectPipelineCache.get(matchedRepo.repoRoot);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.defaults;
    }
    if (mtimeMs === null) {
      this.#projectPipelineCache.set(matchedRepo.repoRoot, {
        mtimeMs: null,
        defaults: this.#codingPipelineDefaults,
      });
      return this.#codingPipelineDefaults;
    }
    try {
      const projectCfg = loadFabricConfigForScope(
        {
          cwd: matchedRepo.repoRoot,
          agentDir: this.paths.agentDir,
          projectTrusted: true,
        },
        "project",
      );
      const projectPipeline = projectCfg.agents.codingPipeline;
      if (!projectPipeline) {
        this.#projectPipelineCache.set(matchedRepo.repoRoot, {
          mtimeMs,
          defaults: this.#codingPipelineDefaults,
        });
        return this.#codingPipelineDefaults;
      }
      const { defaultAutoRebase, ...restPipeline } = projectPipeline;
      const merged: DaemonCodingPipelineDefaults = {
        ...this.#codingPipelineDefaults,
        ...restPipeline,
        ...(defaultAutoRebase !== undefined ? { autoRebase: defaultAutoRebase } : {}),
      };
      this.#projectPipelineCache.set(matchedRepo.repoRoot, { mtimeMs, defaults: merged });
      return merged;
    } catch (error) {
      process.stderr.write(
        `[pi-fabric daemon] Failed to load project codingPipeline defaults for ${matchedRepo.repoRoot}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return this.#codingPipelineDefaults;
    }
  }

  #resolveJobPipelinePolicy(
    payload: Record<string, unknown>,
    effectiveCwd: string,
    policyCwd: string,
  ): {
    cpDefaults: DaemonCodingPipelineDefaults;
    verifyCfg: ResolvedVerifyConfig | undefined;
    autoMergeCfg: CodingPipelineAutoMergeConfig | undefined;
  } {
    const cpDefaults = this.#resolveCodingPipelineDefaultsForCwd(policyCwd);
    const verifyCfg = normalizeVerifyConfig(
      sanitizeVerifyInput(payload.verify),
      effectiveCwd,
      cpDefaults,
    );
    const autoMergeCfg = normalizeAutoMergeConfig(
      sanitizeAutoMergeInput(payload.autoMerge) ?? (cpDefaults.defaultAutoMerge ? true : undefined),
      cpDefaults,
    );
    return { cpDefaults, verifyCfg, autoMergeCfg };
  }

  #startBuildWatch(): void {
    if (this.#buildWatchTimer || this.#closing) return;
    const candidates = this.#buildWatchPaths ?? [
      resolveDaemonEntry("bootstrap", import.meta.url),
      fileURLToPath(import.meta.url),
    ];
    this.#buildWatchMtimes.clear();
    for (const candidate of candidates) {
      const resolved = path.resolve(candidate);
      if (this.#buildWatchMtimes.has(resolved)) continue;
      let mtimeMs: number | undefined;
      try {
        mtimeMs = fs.statSync(resolved).mtimeMs;
      } catch {
        mtimeMs = undefined;
      }
      this.#buildWatchMtimes.set(resolved, mtimeMs);
    }
    const intervalMs = Math.max(50, this.#buildWatchIntervalMs);
    this.#buildWatchTimer = setInterval(() => {
      void this.#checkBuildChanged();
    }, intervalMs);
    this.#buildWatchTimer.unref();
  }

  async #checkBuildChanged(): Promise<void> {
    if (this.#closing || this.#reloadInProgress || this.#buildWatchMtimes.size === 0) return;
    let changed = false;
    for (const [watchPath, initialMtime] of this.#buildWatchMtimes) {
      let currentMtime: number;
      try {
        currentMtime = fs.statSync(watchPath).mtimeMs;
      } catch {
        continue;
      }
      if (initialMtime === undefined) {
        this.#buildWatchMtimes.set(watchPath, currentMtime);
        continue;
      }
      if (currentMtime !== initialMtime) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    const engineStatus = this.#factoryEngine.status();
    if (
      engineStatus.activeJobs > 0 ||
      this.#pipelineActive.size > 0 ||
      this.#activeGcRuns.size > 0
    ) {
      return;
    }
    const snap = await this.status().catch(() => undefined);
    if (!snap || snap.activeConversations > 0) return;
    this.requestReload();
  }

  requestReload(): DaemonReloadResult {
    const activeCount = (): number =>
      this.#factoryEngine.status().activeJobs + this.#pipelineActive.size;
    const drainedJobs = activeCount();
    if (this.#reloadInProgress || this.#closing) {
      return {
        reloading: true,
        exitCode: DAEMON_RELOAD_EXIT_CODE,
        drainedJobs,
      };
    }
    this.#reloadInProgress = true;
    const finishReload = (): void => {
      if (this.#reloadDrainTimer) {
        clearInterval(this.#reloadDrainTimer);
        this.#reloadDrainTimer = undefined;
      }
      if (this.#closing) return;
      void this.close()
        .catch(() => undefined)
        .finally(() => {
          this.#options.onReloadRequested?.(DAEMON_RELOAD_EXIT_CODE);
        });
    };
    if (drainedJobs === 0 || this.#reloadDrainTimeoutMs <= 0) {
      setImmediate(finishReload);
    } else {
      const deadline = Date.now() + this.#reloadDrainTimeoutMs;
      this.#reloadDrainTimer = setInterval(() => {
        if (this.#closing) {
          if (this.#reloadDrainTimer) {
            clearInterval(this.#reloadDrainTimer);
            this.#reloadDrainTimer = undefined;
          }
          return;
        }
        if (activeCount() === 0 || Date.now() >= deadline) {
          finishReload();
        }
      }, 50);
      this.#reloadDrainTimer.unref();
    }
    return {
      reloading: true,
      exitCode: DAEMON_RELOAD_EXIT_CODE,
      drainedJobs,
    };
  }

  #withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(repoRoot);
    const prev = this.#repoOpChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.#repoOpChains.set(key, chained);
    return prev.then(fn).finally(() => {
      release();
      if (this.#repoOpChains.get(key) === chained) {
        this.#repoOpChains.delete(key);
      }
    });
  }

  async #syncSingleFactoryRepoUnlocked(resolvedRoot: string): Promise<DaemonFactoryRepoSyncResult> {
    this.#projectPipelineCache.delete(resolvedRoot);
    this.#decisionSweeper.pinRoot(resolvedRoot);
    const removedActorIds: string[] = [];
    const sync = reconcileRepoManifest(this.#factoryStore, resolvedRoot, {
      onActorRemoved: (actorId) => {
        removedActorIds.push(actorId);
      },
      knownSkillPacks: this.#knownSkillPackNames,
    });
    for (const actorId of removedActorIds) {
      this.#evictActorSkillsCache(actorId);
    }
    if (sync.synced && !sync.skipped) {
      for (const actor of this.#factoryStore.listActors()) {
        if (actor.cwd === resolvedRoot || actor.cwd.startsWith(`${resolvedRoot}${path.sep}`)) {
          this.#evictActorSkillsCache(actor.id);
        }
      }
    }
    if (removedActorIds.length > 0) {
      await Promise.all(
        removedActorIds.map((actorId) => this.deleteConversation(`actor:${actorId}`).catch(() => undefined)),
      );
    }
    this.#factoryEngine.emitExternalEvent({
      topic: "factory.repo.synced",
      source: "server",
      cwd: resolvedRoot,
      payload: {
        repoRoot: resolvedRoot,
        synced: sync.synced,
        skipped: sync.skipped === true,
        schedulesUpserted: sync.schedulesUpserted,
        schedulesRemoved: sync.schedulesRemoved,
        actorsUpserted: sync.actorsUpserted,
        actorsRemoved: sync.actorsRemoved,
        ...(sync.error ? { error: sync.error } : {}),
      },
    });
    this.#factoryEngine.refreshExternalChanges();
    return sync;
  }

  #syncWatchedRepoIfEnabled(repoRoot: string): Promise<DaemonFactoryRepoSyncResult | undefined> {
    const resolvedRoot = path.resolve(repoRoot);
    return this.#withRepoLock(resolvedRoot, async () => {
      const current = this.#factoryStore.getRepo(resolvedRoot);
      if (!current || !current.enabled) return undefined;
      return this.#syncSingleFactoryRepoUnlocked(current.repoRoot);
    });
  }

  async watchFactoryRepo(repoRootInput: string): Promise<{
    repo: DaemonFactoryRepoRecord;
    sync: DaemonFactoryRepoSyncResult;
  }> {
    const raw = String(repoRootInput ?? "").trim();
    if (!raw) throw new Error("factory.repos.watch requires repoRoot");
    const resolvedRoot = path.resolve(raw);
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      throw new Error(`Watched repo root does not exist: ${resolvedRoot}`);
    }
    return this.#withRepoLock(resolvedRoot, async () => {
      this.#factoryStore.upsertRepo(resolvedRoot, { enabled: true });
      const sync = await this.#syncSingleFactoryRepoUnlocked(resolvedRoot);
      const repo = this.#factoryStore.getRepo(resolvedRoot);
      if (!repo) {
        throw new Error(`Watched repo was removed during sync: ${resolvedRoot}`);
      }
      return { repo, sync };
    });
  }

  async unwatchFactoryRepo(repoRootInput: string): Promise<{ removed: boolean }> {
    const raw = String(repoRootInput ?? "").trim();
    if (!raw) throw new Error("factory.repos.unwatch requires repoRoot");
    const resolvedRoot = path.resolve(raw);
    return this.#withRepoLock(resolvedRoot, async () => {
      this.#projectPipelineCache.delete(resolvedRoot);
      this.#decisionSweeper.unpinRoot(resolvedRoot);
      const removedActorIds: string[] = [];
      const res = removeRepoManifestEntries(this.#factoryStore, resolvedRoot, {
        deleteRepo: true,
        onActorRemoved: (actorId) => {
          removedActorIds.push(actorId);
        },
      });
      for (const actorId of removedActorIds) {
        this.#evictActorSkillsCache(actorId);
      }
      if (removedActorIds.length > 0) {
        await Promise.all(
          removedActorIds.map((actorId) => this.deleteConversation(`actor:${actorId}`).catch(() => undefined)),
        );
      }
      this.#factoryEngine.refreshExternalChanges();
      return { removed: res.repoRemoved };
    });
  }

  async syncFactoryRepos(repoRootInput?: string): Promise<DaemonFactoryRepoSyncResult[]> {
    if (typeof repoRootInput === "string" && repoRootInput.trim()) {
      const resolvedRoot = path.resolve(repoRootInput.trim());
      return this.#withRepoLock(resolvedRoot, async () => {
        const existing = this.#factoryStore.getRepo(resolvedRoot);
        if (!existing) {
          throw new Error(`Repo is not watched: ${resolvedRoot}`);
        }
        return [await this.#syncSingleFactoryRepoUnlocked(resolvedRoot)];
      });
    }
    const results: DaemonFactoryRepoSyncResult[] = [];
    for (const repo of this.#factoryStore.listRepos()) {
      if (!repo.enabled) continue;
      const sync = await this.#syncWatchedRepoIfEnabled(repo.repoRoot);
      if (sync) results.push(sync);
    }
    return results;
  }

  #markExternalAgentSettled(entry: ExternalAgentEntry, result?: AgentRunResult): void {
    if (result) {
      entry.lastResult = result;
      entry.summary = {
        ...entry.summary,
        status: externalStatusToDaemonStatus(result.status),
        turns: result.turns,
        toolCalls: result.toolCalls,
        usage: result.usage,
        ...(result.error ? { lastError: result.error } : {}),
        updatedAt: Date.now(),
      };
    }
    if (!entry.settled) {
      entry.settled = true;
      this.#stepIdle({ type: "RunEnd" });
    }
  }

  async #getExternalAgentManager(
    parentMeta: DaemonConversationMeta,
    targetCwd: string,
    fabricConfig: FabricConfig,
  ): Promise<AgentManager> {
    const key = `${parentMeta.externalId}:${targetCwd}`;
    const { AgentManager: AgentManagerCtor } = await import("../agents/manager.js");
    // Concurrent spawns must share the same admission limits.
    const existing = this.#externalManagers.get(key);
    if (existing) return existing;
    const workerPaths = resolveDaemonWorkerPaths(import.meta.url);
    const manager = new AgentManagerCtor(targetCwd, fabricConfig.agents, {
      ...workerPaths,
      fullCodeMode: parentMeta.fullCodeMode,
      ...(parentMeta.meshRoot ? { meshRoot: parentMeta.meshRoot } : {}),
      ...(parentMeta.projectRoot ? { projectRoot: parentMeta.projectRoot } : {}),
      mainAgentId: parentMeta.rootId ?? parentMeta.externalId,
      retention: fabricConfig.retention,
      isolateBudgetLedger: true,
      onChildQuestion: (request) => this.#routeExternalChildQuestion(parentMeta, fabricConfig, request),
    });
    this.#externalManagers.set(key, manager);
    return manager;
  }

  /**
   * Route a question from an external child agent. With an interactive client
   * attached to the parent conversation, the owning shard asks it through the
   * conversation's bridged extension context and registered question
   * renderers; otherwise the question becomes a project decision.
   */
  async #routeExternalChildQuestion(
    parentMeta: DaemonConversationMeta,
    fabricConfig: FabricConfig,
    request: AgentChildQuestionRequest,
  ): Promise<AgentChildQuestionResponse> {
    const conversationId = parentMeta.externalId;
    const controller = new AbortController();
    const active = this.#questionAborts.get(conversationId) ?? new Set<AbortController>();
    this.#questionAborts.set(conversationId, active);
    active.add(controller);
    let raisedId: string | undefined;
    const routed: AgentChildQuestionRequest = {
      ...request,
      signal: AbortSignal.any([request.signal, controller.signal]),
      onDecision: (decisionId) => {
        raisedId = decisionId;
        request.onDecision(decisionId);
      },
    };
    try {
      if (this.#findInteractiveWatcher(conversationId)) {
        const { shard } = await this.#shardForConversation(conversationId);
        try {
          const response = await shard.routeChildQuestion(conversationId, routed, {
            questionRenderers: fabricConfig.ui.questionRenderers === true,
          });
          if (routed.signal.aborted) return { cancelled: true };
          if (response !== undefined) return response;
        } catch (error) {
          // The shard may have died after publishing the decision (even before
          // onDecision IPC arrived). Reconcile any open question decision owned
          // by this child run and never fall back to creating a duplicate.
          const store = this.#headlessDecisionStore(parentMeta);
          if (raisedId) {
            await store.cancel(raisedId, { answeredBy: store.identity.id, via: "abort" }).catch(() => undefined);
          } else {
            const open = await store.list({ status: "open" }).catch(() => []);
            for (const record of open) {
              if (record.kind === "question" && record.raisedBy.runId === request.runId) {
                await store.cancel(record.id, { answeredBy: store.identity.id, via: "abort" }).catch(() => undefined);
              }
            }
          }
          throw error;
        }
      }
      return await routeChildQuestion(routed, { store: this.#headlessDecisionStore(parentMeta) });
    } finally {
      active.delete(controller);
      if (!active.size) this.#questionAborts.delete(conversationId);
    }
  }

  async #maybeBuildContextPackTask(parentId: string, seed: unknown, task: string): Promise<string> {
    if (seed !== "context-pack") return task;
    try {
      const { shard: parentShard } = await this.#shardForConversation(parentId);
      const entriesRes = await parentShard.entries({
        conversationId: parentId,
        limit: 40,
        order: "descending",
      });
      return contextPackFromDaemonEntries([...entriesRes.items].reverse(), task);
    } catch {
      // Best-effort context pack: fall back to the original task.
      return task;
    }
  }

  #headlessDecisionStore(parentMeta: DaemonConversationMeta): DecisionStore {
    const root = path.join(parentMeta.projectRoot ?? parentMeta.cwd, ".pi", "fabric", "mesh");
    let store = this.#headlessDecisionStores.get(root);
    if (!store) {
      store = new DecisionStore(new MeshStore(root, 256 * 1024, 1_000), { id: "daemon", name: "daemon", kind: "main" });
      this.#headlessDecisionStores.set(root, store);
    }
    return store;
  }

  #recordDeletedExternalResult(
    id: string,
    result: Awaited<ReturnType<DaemonShardCoordinatorBridge["waitAgent"]>>,
  ): void {
    this.#deletedExternalResults.delete(id);
    this.#deletedExternalResults.set(id, result);
    while (this.#deletedExternalResults.size > 256) {
      const oldest = this.#deletedExternalResults.keys().next().value;
      if (oldest === undefined) break;
      this.#deletedExternalResults.delete(oldest);
    }
  }

  async #cleanupExternalAgentsForParent(parentId: string, hadQuestionAborts: boolean): Promise<void> {
    const ownedEntries: Array<[string, ExternalAgentEntry]> = [];
    for (const [id, entry] of this.#externalAgents) {
      if (entry.parentId === parentId || id === parentId) {
        this.#externalAgents.delete(id);
        ownedEntries.push([id, entry]);
      }
    }
    const ownedManagers: AgentManager[] = [];
    const prefix = `${parentId}:`;
    for (const [key, manager] of this.#externalManagers) {
      if (key.startsWith(prefix)) {
        this.#externalManagers.delete(key);
        ownedManagers.push(manager);
      }
    }
    await Promise.allSettled(
      ownedEntries.map(async ([id, entry]) => {
        let terminal: AgentRunResult | undefined = entry.lastResult;
        if (!entry.settled) {
          if (hadQuestionAborts) {
            try {
              const waited = await entry.manager.wait(id, { timeoutMs: 2_000 });
              if (!("timedOut" in waited && waited.timedOut)) {
                terminal = waited as AgentRunResult;
              }
            } catch {
              // Fall through to explicit stop below.
            }
          }
          if (!terminal) {
            try {
              terminal = await entry.manager.stop(id);
            } catch {
              // Fall through with summary snapshot.
            }
          }
          this.#markExternalAgentSettled(entry, terminal);
        }
        this.#recordDeletedExternalResult(id, {
          status: terminal?.status ?? (entry.summary.status === "idle" ? "completed" : entry.summary.status),
          text: terminal?.text ?? "",
          ...(terminal?.value !== undefined ? { structured: terminal.value } : {}),
          ...(terminal?.error !== undefined
            ? { error: terminal.error }
            : entry.summary.lastError !== undefined
              ? { error: entry.summary.lastError }
              : {}),
          usage: terminal?.usage ?? entry.summary.usage,
          ...(terminal?.pipeline !== undefined ? { pipeline: terminal.pipeline } : {}),
          ...(terminal?.worktreeResult !== undefined ? { worktreeResult: terminal.worktreeResult } : {}),
        });
      }),
    );
    await Promise.allSettled(ownedManagers.map((manager) => manager.close()));
  }

  async #spawnExternalAgent(
    parentMeta: DaemonConversationMeta,
    targetCwd: string,
    fabricConfig: FabricConfig,
    request: Record<string, unknown>,
    task: string,
    requestedRunner?: string,
    writePolicy?: DaemonConversationMeta["writePolicy"],
    externalSkills?: ExternalSkillsLaunch,
  ): Promise<DaemonConversationSummary> {
    const manager = await this.#getExternalAgentManager(parentMeta, targetCwd, fabricConfig);
    const runRequest = buildExternalAgentRequest(
      parentMeta,
      targetCwd,
      request,
      task,
      requestedRunner,
      writePolicy,
      externalSkills,
    );
    this.#stepIdle({ type: "RunStart" });
    try {
      const handle = await manager.spawn(runRequest);
      const now = Date.now();
      const rootId = parentMeta.rootId ?? parentMeta.externalId;
      const summary: DaemonConversationSummary = {
        id: handle.id,
        durableId: handle.id,
        kind: "agent",
        name: handle.name,
        cwd: handle.cwd,
        shardId: -1,
        fullCodeMode: parentMeta.fullCodeMode,
        status: handle.status === "queued" ? "running" : handle.status === "running" ? "running" : "idle",
        ...(handle.model ? { model: handle.model } : {}),
        ...(handle.thinking ? { thinking: handle.thinking } : {}),
        turns: 0,
        toolCalls: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        createdAt: now,
        updatedAt: now,
        parentId: parentMeta.externalId,
        rootId,
      };
      const entry: ExternalAgentEntry = {
        manager,
        parentId: parentMeta.externalId,
        rootId,
        summary,
        settled: false,
      };
      this.#externalAgents.set(handle.id, entry);
      // agents.spawn may never be waited on. Notification settings and
      // caller timeouts must not control daemon liveness.
      void manager.wait(handle.id).then(
        (result) => this.#markExternalAgentSettled(entry, result),
        (error) => {
          if (entry.settled) return;
          entry.summary = { ...entry.summary, status: "failed", lastError: String(error), updatedAt: Date.now() };
          this.#markExternalAgentSettled(entry);
        },
      );
      return summary;
    } catch (error) {
      this.#stepIdle({ type: "RunEnd" });
      throw error;
    }
  }

  #createBridge(): DaemonShardCoordinatorBridge {
    return {
      spawnAgent: async (parentMeta, request) => {
        const task = typeof request.task === "string" ? request.task : "";
        if (!task.trim()) throw new Error("agents.spawn requires a non-empty task");
        const rootId = parentMeta.rootId ?? parentMeta.externalId;
        const parentDepth = this.#resolveParentDepth(parentMeta);
        const childDepth = parentDepth + 1;
        if (this.maxAgentDepth > 0 && childDepth > this.maxAgentDepth) {
          throw new Error(`Nested agent depth limit exceeded (${childDepth} > ${this.maxAgentDepth})`);
        }
        if (this.maxConcurrentAgents > 0) {
          let activeExternal = 0;
          for (const entry of this.#externalAgents.values()) {
            if (!entry.settled && entry.rootId === rootId) activeExternal++;
          }
          const active = this.#indexDb.countActiveByRoot(rootId, "agent") + activeExternal;
          if (active >= this.maxConcurrentAgents) {
            throw new Error(
              `Nested agent concurrency limit reached (${active}/${this.maxConcurrentAgents} active for root ${rootId})`,
            );
          }
        }
        if (this.budgetUsd > 0) {
          let externalCost = 0;
          for (const entry of this.#externalAgents.values()) {
            if (entry.rootId === rootId) externalCost += entry.summary.usage.cost;
          }
          const spent = this.#indexDb.sumCostByRoot(rootId) + externalCost;
          if (!budgetAdmits(spent, this.budgetUsd)) {
            throw new Error(`Root conversation budget exhausted ($${spent.toFixed(4)} >= $${this.budgetUsd.toFixed(4)})`);
          }
        }
        const childId = randomUUID().replaceAll("-", "");
        const requestedCwd =
          typeof request.cwd === "string" ? path.resolve(parentMeta.cwd, request.cwd) : parentMeta.cwd;
        const policyReq = {
          ...(request.readOnly !== undefined ? { readOnly: request.readOnly as boolean } : {}),
          ...(request.writableRoots !== undefined ? { writableRoots: request.writableRoots as string[] } : {}),
          ...(request.deniedReadRoots !== undefined ? { deniedReadRoots: request.deniedReadRoots as string[] } : {}),
          ...(request.shell !== undefined ? { shell: request.shell as "deny" | "unconfined" } : {}),
        };
        checkWritePolicyRequest(policyReq);
        if (parentMeta.writePolicy?.readOnly && (policyReq.readOnly === false || policyReq.writableRoots?.length)) {
          throw new Error("A read-only agent cannot launch a writable child");
        }
        const requestedRunner =
          typeof request.runner === "string" && request.runner.trim() ? request.runner.trim() : undefined;
        const fabricConfig = loadFabricConfig({
          cwd: requestedCwd,
          agentDir: this.paths.agentDir,
          projectTrusted: false,
        });
        const hasLaunchWrapper = Boolean(fabricConfig.agents.launchWrapper && fabricConfig.agents.launchWrapper.length > 0);
        const effectiveReadOnly = policyReq.readOnly ?? parentMeta.writePolicy?.readOnly ?? false;
        if (effectiveReadOnly && typeof request.worktreeSetup === "string" && request.worktreeSetup.trim()) {
          throw new Error("Read-only agents cannot run worktreeSetup");
        }
        const effectiveTask = await this.#maybeBuildContextPackTask(parentMeta.externalId, request.seed, task);
        const routeThroughAgentManager =
          (requestedRunner !== undefined && requestedRunner !== "pi-durable") ||
          (hasLaunchWrapper && !this.#options.models);
        if (routeThroughAgentManager) {
          const externalPolicy = resolveChildWritePolicy(policyReq, parentMeta.writePolicy, requestedCwd);
          const externalSkills = await this.#resolveSkillsLaunch(request.skills, requestedCwd);
          return this.#spawnExternalAgent(
            parentMeta,
            requestedCwd,
            fabricConfig,
            request,
            effectiveTask,
            requestedRunner,
            externalPolicy,
            externalSkills,
          );
        }
        const cpDefaults = this.#resolveCodingPipelineDefaultsForCwd(requestedCwd);
        const sanitizedVerify = sanitizeVerifyInput(request.verify);
        const sanitizedAutoMerge = sanitizeAutoMergeInput(request.autoMerge);
        const useWorktree =
          request.worktree === true
            ? true
            : request.worktree === false
              ? false
              : !effectiveReadOnly && cpDefaults.defaultWorktree === true
                ? await isGitRepository(requestedCwd)
                : false;

        let childCwd = requestedCwd;
        let worktreeMeta: DaemonConversationWorktreeMeta | undefined;
        if (useWorktree) {
          const lease = await this.#worktrees.create(
            childId,
            requestedCwd,
            typeof request.name === "string" ? request.name : "agent",
            typeof request.cwd === "string",
            this.#worktreeDefaults,
          );
          worktreeMeta = leaseToWorktreeMeta(lease);
          childCwd = lease.cwd;
          const setupCmd =
            !effectiveReadOnly
              ? typeof request.worktreeSetup === "string" && request.worktreeSetup.trim()
                ? request.worktreeSetup.trim()
                : this.#worktreeDefaults.setup
              : undefined;
          if (setupCmd) {
            try {
              await this.#worktrees.setup(childId, setupCmd);
            } catch (error) {
              await this.#worktrees.cleanup(childId, true).catch(() => undefined);
              throw error;
            }
          }
        }

        let created: DaemonConversationSummary | undefined;
        try {
          const verifyCfg = normalizeVerifyConfig(sanitizedVerify, childCwd, cpDefaults);
          const autoCommit =
            typeof request.autoCommit === "boolean"
              ? request.autoCommit
              : Boolean(worktreeMeta && cpDefaults.defaultAutoCommit);
          const autoMergeCfg = normalizeAutoMergeConfig(
            sanitizedAutoMerge ?? (cpDefaults.defaultAutoMerge ? true : undefined),
            cpDefaults,
          );
          const commitMessage =
            typeof request.commitMessage === "string" && request.commitMessage.trim()
              ? request.commitMessage.trim()
              : undefined;
          const childWritePolicy = resolveChildWritePolicy(policyReq, parentMeta.writePolicy, childCwd);
          const spawnModel = await this.#resolveModelSelection(request);
          const spawnSkills = await this.#resolveSkillsLaunch(request.skills, childCwd);
          const spawnPromptParts = [
            typeof request.systemPrompt === "string" ? request.systemPrompt.trim() : "",
            spawnSkills?.systemPrompt ?? "",
          ].filter(Boolean);
          const spawnSystemPrompt = spawnPromptParts.length > 0 ? spawnPromptParts.join("\n\n") : undefined;
          created = await this.createConversation({
            id: childId,
            kind: "agent",
            name: typeof request.name === "string" ? request.name : "agent",
            cwd: childCwd,
            ...(parentMeta.projectRoot ? { projectRoot: parentMeta.projectRoot } : {}),
            ...(parentMeta.meshRoot ? { meshRoot: parentMeta.meshRoot } : {}),
            parentId: parentMeta.externalId,
            rootId,
            lineage: {
              version: 1,
              rootSessionId: parentMeta.lineage?.rootSessionId ?? rootId,
              parentSessionId: parentMeta.externalId,
              parentRunId: parentMeta.externalId,
              runId: childId,
              depth: childDepth,
              childIndex: 0,
              worker: true,
            },
            ...(spawnModel.model ? { model: spawnModel.model } : {}),
            ...(request.modelMatch === "exact" || request.modelMatch === "fallback" ? { modelMatch: request.modelMatch } : {}),
            ...(spawnModel.thinking ? { thinking: spawnModel.thinking } : {}),
            ...(spawnSkills ? { childSkills: spawnSkills.childSkills } : {}),
            bashSandbox: this.#shardRuntime.bashSandbox ?? "auto",
            ...(Array.isArray(request.tools) ? { tools: request.tools.filter((t): t is string => typeof t === "string") } : {}),
            fullCodeMode: parentMeta.fullCodeMode,
            recursive: request.recursive === true,
            ...((typeof request.extensions === "boolean" ? request.extensions : parentMeta.piExtensionsEnabled) !== undefined
              ? { piExtensionsEnabled: typeof request.extensions === "boolean" ? request.extensions : parentMeta.piExtensionsEnabled }
              : {}),
            ...(spawnSystemPrompt ? { systemPrompt: spawnSystemPrompt } : {}),
            ...(typeof request.maxTurns === "number" ? { maxTurns: request.maxTurns } : {}),
            ...(childWritePolicy ? { writePolicy: childWritePolicy } : {}),
            ...(worktreeMeta ? { worktree: worktreeMeta } : {}),
          });
          const inheritedActorCtx =
            this.#activeActorTurnByConv.get(parentMeta.externalId) ??
            this.#childActorHopByConv.get(parentMeta.externalId);
          if (inheritedActorCtx) {
            this.#recordChildActorHop(childId, inheritedActorCtx);
          }
          if (verifyCfg || (worktreeMeta && (autoCommit || autoMergeCfg))) {
            await this.#startConversationWithPipeline({
              conversationId: created.id,
              cwd: childCwd,
              ...(parentMeta.projectRoot ? { observationCwd: parentMeta.projectRoot } : {}),
              content: effectiveTask,
              requestId: created.id,
              hasWorktree: Boolean(worktreeMeta),
              autoCommit,
              ...(worktreeMeta ? { worktreeMeta } : {}),
              ...(verifyCfg ? { verifyCfg } : {}),
              ...(autoMergeCfg ? { autoMergeCfg } : {}),
              ...(commitMessage ? { commitMessage } : {}),
            });
          } else {
            await this.#submitRaw({ conversationId: created.id, content: effectiveTask, requestId: created.id });
          }
        } catch (error) {
          this.#childActorHopByConv.delete(childId);
          if (worktreeMeta) {
            await this.#worktrees.cleanup(childId, true).catch(() => undefined);
          }
          if (created && this.#indexDb.get(created.id)?.worktree) {
            this.#indexDb.setWorktree(created.id, null);
          }
          throw error;
        }
        return created;
      },
      waitAgent: async (id, timeoutMs) => {
        const external = this.#externalAgents.get(id);
        if (external) {
          const waited = await external.manager.wait(id, timeoutMs !== undefined ? { timeoutMs } : undefined);
          if ("timedOut" in waited && waited.timedOut) {
            return {
              status: "running",
              text: "",
              error: "wait timed out",
            };
          }
          const result = waited as AgentRunResult;
          this.#markExternalAgentSettled(external, result);
          return {
            status: result.status,
            text: result.text,
            ...(result.value !== undefined ? { structured: result.value } : {}),
            ...(result.error !== undefined ? { error: result.error } : {}),
            ...(result.usage !== undefined ? { usage: result.usage } : {}),
            ...(result.pipeline !== undefined ? { pipeline: result.pipeline } : {}),
            ...(result.worktreeResult !== undefined ? { worktreeResult: result.worktreeResult } : {}),
          };
        }
        const deletedExternal = this.#deletedExternalResults.get(id);
        if (deletedExternal) {
          return deletedExternal;
        }
        const res = await this.waitForSettlement(id, timeoutMs);
        return {
          status: res.status,
          text: res.text ?? "",
          ...(res.structured !== undefined ? { structured: res.structured } : {}),
          ...(res.error !== undefined ? { error: res.error } : {}),
          ...(res.usage !== undefined ? { usage: res.usage } : {}),
          ...(res.pipeline !== undefined ? { pipeline: res.pipeline } : {}),
          ...(res.worktree !== undefined ? { worktree: res.worktree } : {}),
        };
      },
      listAgents: async (parentId) => {
        const durable = this.#indexDb.list({ ...(parentId ? { parentId } : {}), kind: "agent", limit: 500 });
        const external: DaemonConversationSummary[] = [];
        for (const entry of this.#externalAgents.values()) {
          if (!parentId || entry.parentId === parentId) external.push(entry.summary);
        }
        return [...external, ...durable];
      },
      steerAgent: async (id, message) => {
        const external = this.#externalAgents.get(id);
        if (external) {
          external.manager.steer(id, message);
          return;
        }
        await this.submit({ conversationId: id, content: message, whenBusy: "steer" });
      },
      followUpAgent: async (id, message) => {
        const external = this.#externalAgents.get(id);
        if (external) {
          external.manager.followUp(id, message);
          return;
        }
        await this.submit({ conversationId: id, content: message, whenBusy: "followUp" });
      },
      stopAgent: async (id) => {
        const external = this.#externalAgents.get(id);
        if (external) {
          const stopped = await external.manager.stop(id);
          this.#markExternalAgentSettled(external, stopped);
          return;
        }
        await this.abort(id);
      },
      diffAgent: async (id, options) => this.diffConversation(id, options),
      mergeAgent: async (id, options) => this.mergeConversation(id, options),
      cleanupAgentWorktree: async (id, deleteBranch) => this.cleanupConversationWorktree(id, deleteBranch),
      factoryStatus: async () => this.#factoryEngine.status(),
      factoryEnqueueJob: async (params) => this.#enqueueFactoryJobWithOrigin(params),
      factoryGetJob: async (id) => this.#factoryEngine.getJob(id) ?? null,
      factoryListJobs: async (filter) => this.#factoryEngine.listJobs(filter),
      factoryRetryJob: async (id, options) => {
        const callerCtx = this.#resolveActorCallerContext(options ?? {});
        const mergedOptions = {
          ...(options?.cascade ? { cascade: true } : {}),
          ...callerCtx,
        };
        return this.#factoryEngine.retryJob(
          id,
          Object.keys(mergedOptions).length > 0 ? mergedOptions : undefined,
        );
      },
      factoryCancelJob: async (id) => this.#factoryEngine.cancelJob(id),
      factoryDiffJob: async (id, options) => this.factoryDiffJob(id, options),
      factoryMergeJob: async (id, options) => this.factoryMergeJob(id, options),
      factoryUpsertSchedule: async (params) =>
        this.#factoryEngine.upsertSchedule(sanitizeExternalScheduleParams(params, this.#knownSkillPackNames)),
      factoryListSchedules: async () => this.#factoryEngine.listSchedules(),
      factoryDeleteSchedule: async (id) => ({ deleted: this.#factoryEngine.deleteSchedule(id) }),
      factoryUpsertActor: async (params) => {
        const sanitized = this.#sanitizeActorUpsertParams(params);
        const actor = this.#factoryEngine.upsertActor(sanitized);
        this.#evictActorSkillsCache(actor.id);
        return actor;
      },
      factoryListActors: async (cwd) => this.#factoryEngine.listActors(cwd),
      factoryDeleteActor: async (idOrName, cwd) => ({ deleted: await this.#factoryEngine.deleteActor(idOrName, cwd) }),
      factoryAskActor: async (idOrName, message, data, timeoutMs, cwd, originContext) => {
        const callerCtx = this.#resolveActorCallerContext(originContext ?? {});
        return this.#factoryEngine.askActor(
          idOrName,
          message,
          data,
          timeoutMs,
          cwd,
          Object.keys(callerCtx).length > 0 ? callerCtx : undefined,
        );
      },
      factoryTellActor: async (idOrName, message, data, cwd, originContext) => {
        const callerCtx = this.#resolveActorCallerContext(originContext ?? {});
        return this.#factoryEngine.tellActor(
          idOrName,
          message,
          data,
          cwd,
          Object.keys(callerCtx).length > 0 ? callerCtx : undefined,
        );
      },
      factoryListEvents: async (filter) => this.#factoryEngine.listEvents(filter),
      onDecisionChanged: (info) => {
        if (info.change !== "raised" || this.#closing) return;
        this.#decisionSweeper.emitRaised(info.meshRoot, info.cwd, info.record);
      },
      onConversationUpdated: (summary) => {
        this.#indexDb.upsert(summary);
      },
      onApprovalRequested: (approval) => {
        this.#pendingApprovals.set(`${approval.conversationId}:${approval.taskId}:${approval.key}`, approval);
        this.#indexDb.patch(approval.conversationId, { status: "waiting", updatedAt: Date.now() });
        this.#broadcastConversationEvent(approval.conversationId, { kind: "approval_request", approval });
      },
      onUiEffect: (conversationId, effect) => {
        this.#recordUiEffect(conversationId, effect);
        this.#broadcastConversationEvent(conversationId, { kind: "ui_effect", conversationId, effect });
      },
      requestUiPrompt: (conversationId, prompt, id) => this.#requestUiPrompt(conversationId, prompt, id),
      cancelUiPrompt: (id) => this.#cancelUiPrompt(id),
      onSubmissionSettled: (settled) => {
        this.#stepIdle({ type: "RunEnd" });
        if (this.#pipelineActive.has(settled.conversationId)) {
          if (!this.#wakeTurnWaiter(settled.conversationId, settled.submissionId, settled)) {
            this.#earlyTurnSettlements.get(settled.conversationId)?.set(settled.submissionId, settled);
          }
          return;
        }
        if (this.#closing) {
          const waiters = this.#waiters.get(settled.conversationId);
          if (waiters) {
            this.#waiters.delete(settled.conversationId);
            for (const resolve of waiters) resolve(settled);
          }
          return;
        }
        const row = this.#indexDb.get(settled.conversationId);
        if (row && (row.status === "running" || row.status === "waiting" || row.status === "sleeping")) {
          const nextStatus =
            settled.status === "unanswered"
              ? (settled.reason === "aborted" ? "stopped" : "failed")
              : row.kind === "agent"
                ? "completed"
                : "idle";
          this.#indexDb.patch(settled.conversationId, {
            status: nextStatus,
            ...(settled.error ? { lastError: settled.error } : {}),
            updatedAt: Date.now(),
          });
        }
        const enriched: SettlementResult = row?.worktree ? { ...settled, worktree: row.worktree } : settled;
        this.#recordSettlement(enriched);
        const waiters = this.#waiters.get(settled.conversationId);
        if (waiters) {
          this.#waiters.delete(settled.conversationId);
          for (const resolve of waiters) resolve(enriched);
        }
        this.#broadcastConversationEvent(settled.conversationId, {
          kind: "submission_settled",
          ...enriched,
        });
      },
    };
  }

  async #ensureShard(shardId: number): Promise<ShardHandle> {
    const existing = this.#shards.get(shardId);
    if (existing) return existing;
    const inflight = this.#openingShards.get(shardId);
    if (inflight) return inflight;

    const dbPath = path.join(this.paths.stateDir, `shard-${shardId}.sqlite`);
    const contextRetentionMs = this.#options.contextRetentionMs ?? DEFAULT_DAEMON_CONTEXT_RETENTION_MS;
    const documentRetentionMs = this.#options.documentRetentionMs ?? DEFAULT_DAEMON_DOCUMENT_RETENTION_MS;
    const bridge = this.#createBridge();

    const opening = (async (): Promise<ShardHandle> => {
      const hasEmbeddedHooks = Boolean(
        this.#options.models ||
          this.#options.listModels ||
          this.#options.defaultModel ||
          this.#options.extensions?.length ||
          this.#options.replaceCodingTools ||
          this.#options.providers ||
          this.#options.storageFactory ||
          this.#options.piExtensionFactories?.length,
      );
      const runInProcess = shardId === 0 || this.#options.inProcessShards === true || hasEmbeddedHooks;
      const handle = runInProcess
        ? wrapLocalShard(
            await DaemonShard.open({
              shardId,
              dbPath,
              agentDir: this.paths.agentDir,
              contextRetentionMs,
              documentRetentionMs,
              ...(this.#options.models ? { models: this.#options.models } : {}),
              ...(this.#options.listModels ? { listModels: this.#options.listModels } : {}),
              ...(this.#options.defaultModel ? { defaultModel: this.#options.defaultModel } : {}),
              ...(this.#options.extensions ? { extensions: this.#options.extensions } : {}),
              ...(this.#options.replaceCodingTools ? { replaceCodingTools: true } : {}),
              ...(this.#options.providers ? { providers: this.#options.providers } : {}),
              ...(this.#options.storageFactory ? { storageFactory: this.#options.storageFactory } : {}),
              ...(this.#options.bridgePiExtensions !== undefined
                ? { bridgePiExtensions: this.#options.bridgePiExtensions }
                : {}),
              ...(this.#options.loadPiExtensions !== undefined
                ? { loadPiExtensions: this.#options.loadPiExtensions }
                : {}),
              ...(this.#options.piExtensionPaths ? { piExtensionPaths: this.#options.piExtensionPaths } : {}),
              ...(this.#options.piExtensionFactories
                ? { piExtensionFactories: this.#options.piExtensionFactories }
                : {}),
              ...(this.#options.durableExtensionPaths
                ? { durableExtensionPaths: this.#options.durableExtensionPaths }
                : {}),
              ...(this.#shardRuntime.bashSandbox ? { bashSandbox: this.#shardRuntime.bashSandbox } : {}),
              ...(this.#shardRuntime.defaultHashline !== undefined
                ? { defaultHashline: this.#shardRuntime.defaultHashline }
                : {}),
              modelAliases: this.#shardRuntime.modelAliases,
              bridge,
            }),
          )
        : await spawnRemoteShard({
            shardId,
            dbPath,
            agentDir: this.paths.agentDir,
            contextRetentionMs,
            documentRetentionMs,
            ...(this.#options.bridgePiExtensions !== undefined
              ? { bridgePiExtensions: this.#options.bridgePiExtensions }
              : {}),
            ...(this.#options.loadPiExtensions !== undefined
              ? { loadPiExtensions: this.#options.loadPiExtensions }
              : {}),
            ...(this.#options.piExtensionPaths?.length
              ? { piExtensionPaths: this.#options.piExtensionPaths }
              : {}),
            ...(this.#options.durableExtensionPaths?.length
              ? { durableExtensionPaths: this.#options.durableExtensionPaths }
              : {}),
            ...(this.#shardRuntime.bashSandbox ? { bashSandbox: this.#shardRuntime.bashSandbox } : {}),
            ...(this.#shardRuntime.defaultHashline !== undefined
              ? { defaultHashline: this.#shardRuntime.defaultHashline }
              : {}),
            modelAliases: this.#shardRuntime.modelAliases,
            bridge,
            onExit: (reason) => {
              this.#handleShardExit(shardId, handle, reason);
            },
          });
      this.#shards.set(shardId, handle);
      return handle;
    })().finally(() => {
      this.#openingShards.delete(shardId);
    });

    this.#openingShards.set(shardId, opening);
    return opening;
  }

  #effectiveOpenShardCount(): number {
    let highest = 0;
    for (const id of this.#shards.keys()) if (id > highest) highest = id;
    for (const id of this.#openingShards.keys()) if (id > highest) highest = id;
    for (const [id, count] of this.#inFlightCreatesByShard) {
      if (count > 0 && id > highest) highest = id;
    }
    return Math.max(1, Math.min(this.maxShards, Math.max(this.#shards.size, highest + 1)));
  }

  #reserveShardForNew(explicitShardId?: number): number {
    const counts = this.#indexDb.countLiveByShard();
    const openShards = this.#effectiveOpenShardCount();
    const shardLoad = (id: number): number =>
      (counts.get(id) ?? 0) + (this.#inFlightCreatesByShard.get(id) ?? 0);

    let leastLoadedShard = 0;
    let leastLoadedCount = shardLoad(0);
    for (let id = 1; id < openShards; id++) {
      const count = shardLoad(id);
      if (count < leastLoadedCount) {
        leastLoadedCount = count;
        leastLoadedShard = id;
      }
    }
    const route = decideDaemonShardRoute({
      maxShards: this.maxShards,
      openShards,
      softLimit: this.shardSoftLimit,
      ...(explicitShardId !== undefined ? { requestedShard: explicitShardId } : {}),
      leastLoadedShard,
      leastLoadedCount,
    });
    if (!route.valid) {
      throw new Error(
        `Invalid shard route configuration (maxShards=${this.maxShards}, openShards=${openShards}${explicitShardId !== undefined ? `, requestedShard=${explicitShardId}` : ""})`,
      );
    }
    const selected = route.selectedShard;
    this.#inFlightCreatesByShard.set(selected, (this.#inFlightCreatesByShard.get(selected) ?? 0) + 1);
    return selected;
  }

  #releaseShardReservation(shardId: number): void {
    const next = (this.#inFlightCreatesByShard.get(shardId) ?? 0) - 1;
    if (next > 0) this.#inFlightCreatesByShard.set(shardId, next);
    else this.#inFlightCreatesByShard.delete(shardId);
  }

  async #shardForConversation(idOrPrefix: string): Promise<{ shard: ShardHandle; summary: DaemonConversationSummary }> {
    const summary = this.#indexDb.resolve(idOrPrefix);
    if (!summary) throw new Error(`Unknown daemon conversation: ${idOrPrefix}`);
    const shard = await this.#ensureShard(summary.shardId);
    return { shard, summary };
  }

  async createConversation(params: DaemonCreateConversationParams): Promise<DaemonConversationSummary> {
    if (params.cwd) {
      const baseCwd = path.resolve(params.projectRoot ?? params.cwd);
      const meshRoot = params.meshRoot ? path.resolve(params.meshRoot) : path.join(baseCwd, ".pi", "fabric", "mesh");
      this.#decisionSweeper.trackRoot(baseCwd, meshRoot);
    }
    const explicitId = params.id?.trim() || undefined;
    if (explicitId) {
      const existing = this.#indexDb.get(explicitId);
      if (existing) {
        const shard = await this.#ensureShard(existing.shardId);
        if (params.updateIfExists === true) {
          const rawUpdated = await shard.createConversation({ ...params, id: existing.id });
          const updated = params.worktree
            ? { ...rawUpdated, worktree: params.worktree }
            : existing.worktree
              ? { ...rawUpdated, worktree: existing.worktree }
              : rawUpdated;
          this.#indexDb.upsert(updated);
          return updated;
        }
        const current = await shard.getConversation(existing.id);
        const resolvedWorktree = params.worktree ?? existing.worktree;
        if (params.worktree) this.#indexDb.setWorktree(existing.id, params.worktree);
        return resolvedWorktree ? { ...current, worktree: resolvedWorktree } : current;
      }
      const inFlight = this.#inFlightCreatesById.get(explicitId);
      if (inFlight) return inFlight;
    }

    const createTask = (async (): Promise<DaemonConversationSummary> => {
      const shardId = this.#reserveShardForNew(params.shardId);
      try {
        const shard = await this.#ensureShard(shardId);
        const rawSummary = await shard.createConversation(explicitId ? { ...params, id: explicitId } : params);
        const summary = params.worktree ? { ...rawSummary, worktree: params.worktree } : rawSummary;
        this.#indexDb.upsert(summary);
        return summary;
      } finally {
        this.#releaseShardReservation(shardId);
      }
    })();

    if (!explicitId) return createTask;
    this.#inFlightCreatesById.set(explicitId, createTask);
    try {
      return await createTask;
    } finally {
      if (this.#inFlightCreatesById.get(explicitId) === createTask) {
        this.#inFlightCreatesById.delete(explicitId);
      }
    }
  }

  async #submitRaw(params: DaemonSubmitParams): Promise<{ submissionId: number; conversationId: string }> {
    const { shard, summary } = await this.#shardForConversation(params.conversationId);
    const previousStatus = summary.status;
    this.#lastSettlement.delete(summary.id);
    this.#indexDb.patch(summary.id, { status: "running", updatedAt: Date.now() });
    this.#stepIdle({ type: "RunStart" });
    try {
      return await shard.submit({ ...params, conversationId: summary.id });
    } catch (error) {
      this.#indexDb.patch(summary.id, { status: previousStatus, updatedAt: Date.now() });
      this.#stepIdle({ type: "RunEnd" });
      throw error;
    }
  }

  async submit(params: DaemonSubmitParams): Promise<{ submissionId: number; conversationId: string }> {
    const { summary } = await this.#shardForConversation(params.conversationId);
    if (params.verify !== undefined) {
      if (this.#pipelineActive.has(summary.id)) {
        throw new Error(`Conversation ${summary.id} already has an active verification pipeline`);
      }
      const cpDefaults = this.#resolveCodingPipelineDefaultsForCwd(
        summary.worktree?.gitRoot ?? summary.projectRoot ?? summary.cwd,
      );
      const verifyCfg = normalizeVerifyConfig(sanitizeVerifyInput(params.verify), summary.cwd, cpDefaults);
      if (verifyCfg) {
        return this.#startConversationWithPipeline({
          conversationId: summary.id,
          cwd: summary.cwd,
          ...(summary.projectRoot ? { observationCwd: summary.projectRoot } : {}),
          content: params.content,
          ...(params.requestId ? { requestId: params.requestId } : {}),
          ...(params.whenBusy ? { whenBusy: params.whenBusy } : {}),
          ...(params.schema ? { schema: params.schema } : {}),
          verifyCfg,
          hasWorktree: false,
          autoCommit: false,
        });
      }
    }
    return this.#submitRaw(params);
  }

  async abort(id: string): Promise<void> {
    const { shard, summary } = await this.#shardForConversation(id);
    this.#pipelineAborts.get(summary.id)?.abort();
    for (const controller of this.#questionAborts.get(summary.id) ?? []) controller.abort();
    const cancelPrompts = () => {
      for (const [promptId, entry] of this.#pendingUiPrompts) {
        if (entry.conversationId === summary.id) this.#cancelUiPrompt(promptId);
      }
    };
    cancelPrompts();
    try {
      await shard.abort(summary.id);
    } finally {
      cancelPrompts();
    }
  }

  #cancelUiPrompt(requestId: string): void {
    const entry = this.#pendingUiPrompts.get(requestId);
    if (!entry || !this.#answerUiPrompt(entry.ownerClientId, { requestId, cancelled: true })) return;
    const owner = [...this.#clients].find((client) => client.id === entry.ownerClientId);
    if (owner) {
      this.#send(owner, {
        type: "event",
        subscriptionId: entry.ownerSubscriptionId,
        event: { kind: "ui_prompt_cancelled", conversationId: entry.conversationId, requestId },
      });
    }
  }

  #resolveWorktreeLease(idOrPrefix: string): { conversationId: string; lease: WorktreeLease } | undefined {
    const summary = this.#indexDb.resolve(idOrPrefix);
    const targetId = summary?.id ?? idOrPrefix;
    const existing = this.#worktrees.get(targetId);
    if (existing) return { conversationId: targetId, lease: existing };
    if (summary?.worktree) {
      const rehydrated = this.#worktrees.rehydrateLease(targetId, summary.worktree);
      if (rehydrated) return { conversationId: targetId, lease: rehydrated };
    }
    return undefined;
  }

  async diffConversation(
    idOrPrefix: string,
    options: { maxChars?: number; files?: readonly string[] } = {},
  ): Promise<AgentWorktreeDiffResult> {
    const resolved = this.#resolveWorktreeLease(idOrPrefix);
    if (!resolved) throw new Error(`No active worktree found for conversation ${idOrPrefix}`);
    return this.#worktrees.diff(resolved.conversationId, options);
  }

  #buildPostMergeVerify(
    verifyInput: CodingPipelineVerifyInput | undefined,
    cwd: string,
    signal?: AbortSignal,
    policyCwd?: string,
  ): AgentWorktreeMergeVerifyOptions | undefined {
    const cpCfg = this.#resolveCodingPipelineDefaultsForCwd(policyCwd ?? cwd);
    const verifyCfg = normalizeVerifyConfig(verifyInput, cwd, cpCfg);
    if (!verifyCfg) return undefined;
    return {
      command: verifyCfg.command,
      timeoutMs: verifyCfg.timeoutMs,
      maxOutputChars: verifyCfg.maxOutputChars,
      sandbox: verifyCfg.sandbox,
      allowNetwork: verifyCfg.allowNetwork,
      ...(verifyCfg.envAllowlist ? { envAllowlist: verifyCfg.envAllowlist } : {}),
      ...(signal ? { signal } : {}),
    };
  }

  async mergeConversation(
    idOrPrefix: string,
    options: {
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
    } = {},
  ): Promise<AgentWorktreeMergeResult> {
    const resolved = this.#resolveWorktreeLease(idOrPrefix);
    if (!resolved) throw new Error(`No active worktree found for conversation ${idOrPrefix}`);
    const summary = this.#indexDb.resolve(idOrPrefix) ?? this.#indexDb.get(resolved.conversationId);
    const worktreeCwd = this.#worktrees.get(resolved.conversationId)?.cwd ?? summary?.cwd ?? process.cwd();
    const repoPolicyCwd = summary?.worktree?.gitRoot ?? resolved.lease.gitRoot ?? summary?.projectRoot ?? worktreeCwd;
    const cpDefaults = this.#resolveCodingPipelineDefaultsForCwd(repoPolicyCwd);
    const postMergeVerify = this.#buildPostMergeVerify(options.verify, worktreeCwd, undefined, repoPolicyCwd);
    const { verify: _rawVerify, onlyWhenBaseMoved, ...restOptions } = options;
    const result = await this.#worktrees.merge(resolved.conversationId, {
      ...restOptions,
      autoCommit: options.autoCommit ?? true,
      parkOnDirtyParent: options.parkOnDirtyParent ?? cpDefaults.parkOnDirtyParent ?? true,
      autoRebase: options.autoRebase ?? cpDefaults.autoRebase ?? false,
      ...(postMergeVerify ? { verify: postMergeVerify } : {}),
      ...(onlyWhenBaseMoved !== undefined ? { onlyWhenBaseMoved } : {}),
    });
    this.#updateWorktreeParkState(
      resolved.conversationId,
      summary?.worktree ?? leaseToWorktreeMeta(resolved.lease),
      result,
      options.dryRun === true,
    );
    if (
      result.parked &&
      (result.parkReason === "conflicts" || result.parkReason === "post_merge_verify_failed")
    ) {
      if (result.parkReason === "post_merge_verify_failed") {
        void this.#sendAlertNotification({
          title: "Post-merge verification failed",
          body: `${resolved.conversationId}: ${result.branch} -> ${result.targetBranch} (worktree parked)`,
          category: "factory.merge_parked",
          urgency: "critical",
          glyph: "󰘬",
        });
      }
      await recordPipelineObservations({
        cwd: resolved.lease.gitRoot,
        agentDir: this.paths.agentDir,
        pipeline: { merge: result },
        sessionId: resolved.conversationId,
      });
    }
    return result;
  }

  async cleanupConversationWorktree(
    idOrPrefix: string,
    deleteBranch = false,
  ): Promise<{ cleanedUp: boolean }> {
    const resolved = this.#resolveWorktreeLease(idOrPrefix);
    if (!resolved) {
      const summary = this.#indexDb.resolve(idOrPrefix);
      if (summary?.worktree && !fs.existsSync(summary.worktree.path)) {
        this.#indexDb.setWorktree(summary.id, null);
        return { cleanedUp: true };
      }
      return { cleanedUp: false };
    }
    const cleanedUp = await this.#worktrees.cleanup(resolved.conversationId, deleteBranch);
    if (cleanedUp) {
      this.#indexDb.setWorktree(resolved.conversationId, null);
    }
    return { cleanedUp };
  }

  async factoryDiffJob(
    jobId: string,
    options: { maxChars?: number; files?: readonly string[] } = {},
  ): Promise<AgentWorktreeDiffResult> {
    const job = this.#factoryStore.getJob(jobId);
    if (!job) throw new Error(`Factory job not found: ${jobId}`);
    return this.diffConversation(job.conversationId ?? `job:${job.id}`, options);
  }

  async factoryMergeJob(
    jobId: string,
    options: {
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
    } = {},
  ): Promise<AgentWorktreeMergeResult> {
    const job = this.#factoryStore.getJob(jobId);
    if (!job) throw new Error(`Factory job not found: ${jobId}`);
    return this.mergeConversation(job.conversationId ?? `job:${job.id}`, options);
  }

  #waitForTurnSettlement(conversationId: string, submissionId: number): Promise<SettlementResult> {
    return new Promise<SettlementResult>((resolve) => {
      let bySub = this.#turnWaiters.get(conversationId);
      if (!bySub) {
        bySub = new Map();
        this.#turnWaiters.set(conversationId, bySub);
      }
      let set = bySub.get(submissionId);
      if (!set) {
        set = new Set();
        bySub.set(submissionId, set);
      }
      set.add(resolve);
    });
  }

  #wakeTurnWaiter(conversationId: string, submissionId: number, result: SettlementResult): boolean {
    const bySub = this.#turnWaiters.get(conversationId);
    const waiters = bySub?.get(submissionId);
    if (!waiters || waiters.size === 0) return false;
    bySub!.delete(submissionId);
    if (bySub!.size === 0) this.#turnWaiters.delete(conversationId);
    for (const resolve of waiters) resolve(result);
    return true;
  }

  #wakeAllTurnWaiters(conversationId: string, result: SettlementResult): void {
    const bySub = this.#turnWaiters.get(conversationId);
    this.#earlyTurnSettlements.delete(conversationId);
    if (!bySub) return;
    this.#turnWaiters.delete(conversationId);
    for (const [subId, waiters] of bySub) {
      for (const resolve of waiters) resolve({ ...result, submissionId: subId });
    }
  }

  #finalizePipelineSettlement(conversationId: string, settled: SettlementResult): void {
    this.#pipelineActive.delete(conversationId);
    this.#pipelineAborts.delete(conversationId);
    this.#turnWaiters.delete(conversationId);
    this.#earlyTurnSettlements.delete(conversationId);
    if (this.#closing) {
      const waiters = this.#waiters.get(conversationId);
      if (waiters) {
        this.#waiters.delete(conversationId);
        for (const resolve of waiters) resolve(settled);
      }
      return;
    }
    const row = this.#indexDb.get(conversationId);
    if (row && (row.status === "running" || row.status === "waiting" || row.status === "sleeping")) {
      const nextStatus =
        settled.status === "unanswered"
          ? (settled.reason === "aborted" ? "stopped" : "failed")
          : row.kind === "agent"
            ? "completed"
            : "idle";
      this.#indexDb.patch(conversationId, {
        status: nextStatus,
        ...(settled.error ? { lastError: settled.error } : {}),
        updatedAt: Date.now(),
      });
    }
    this.#recordSettlement(settled);
    const waiters = this.#waiters.get(conversationId);
    if (waiters) {
      this.#waiters.delete(conversationId);
      for (const resolve of waiters) resolve(settled);
    }
    this.#broadcastConversationEvent(conversationId, {
      kind: "submission_settled",
      ...settled,
    });
  }

  async #startConversationWithPipeline(opts: {
    conversationId: string;
    cwd: string;
    observationCwd?: string;
    content: DaemonSubmitParams["content"];
    requestId?: string;
    whenBusy?: DaemonSubmitParams["whenBusy"];
    schema?: Record<string, unknown>;
    hasWorktree: boolean;
    worktreeMeta?: DaemonConversationWorktreeMeta;
    verifyCfg?: ResolvedVerifyConfig;
    autoCommit: boolean;
    autoMergeCfg?: CodingPipelineAutoMergeConfig;
    commitMessage?: string;
    checkpointJobId?: string;
    existingCheckpoint?: DaemonFactoryJobCheckpoint;
    checkpointAttempt?: number;
  }): Promise<{ submissionId: number; conversationId: string }> {
    const abortCtrl = new AbortController();
    this.#pipelineActive.add(opts.conversationId);
    this.#pipelineAborts.set(opts.conversationId, abortCtrl);

    let currentCheckpoint = opts.existingCheckpoint;
    const persistCheckpoint = (patch: CheckpointPatch): void => {
      if (!opts.checkpointJobId || abortCtrl.signal.aborted || this.#closing) return;
      try {
        const next = buildCheckpoint(currentCheckpoint, {
          ...patch,
          conversationId: opts.conversationId,
          attempt: opts.checkpointAttempt ?? currentCheckpoint?.attempt ?? 0,
          resumable: false,
        });
        if (this.#factoryEngine.updateJobCheckpoint(opts.checkpointJobId, next)) {
          currentCheckpoint = next;
        }
      } catch {
        // Checkpoint persistence is best-effort during active pipeline runs.
      }
    };

    let oracleBaseline: OracleBaselineSnapshot | undefined = deserializeOracleBaseline(
      currentCheckpoint?.oracleBaseline,
    );
    const pastInitialTurn = Boolean(
      currentCheckpoint && stageAtLeast(currentCheckpoint.stage, "initial_turn_done"),
    );
    if (
      !oracleBaseline &&
      !pastInitialTurn &&
      opts.verifyCfg &&
      (opts.verifyCfg.protectTests ?? "existing") !== false
    ) {
      oracleBaseline = await captureOracleBaseline(opts.cwd, {
        ...(opts.verifyCfg.protectedTestPatterns
          ? { extraPatterns: opts.verifyCfg.protectedTestPatterns }
          : {}),
      });
    }

    if (
      opts.checkpointJobId &&
      (!currentCheckpoint ||
        !stageAtLeast(currentCheckpoint.stage, "worktree_ready") ||
        (!currentCheckpoint.oracleBaseline && oracleBaseline !== undefined))
    ) {
      persistCheckpoint({
        stage: "worktree_ready",
        ...(opts.worktreeMeta ? { worktree: opts.worktreeMeta, worktreeSetupDone: true } : {}),
        ...(oracleBaseline ? { oracleBaseline: serializeOracleBaseline(oracleBaseline) } : {}),
      });
    }

    const skipInitialTurn = Boolean(
      currentCheckpoint &&
        stageAtLeast(currentCheckpoint.stage, "initial_turn_done") &&
        currentCheckpoint.firstTurn,
    );

    if (skipInitialTurn && currentCheckpoint?.firstTurn) {
      this.#indexDb.patch(opts.conversationId, { status: "running", updatedAt: Date.now() });
      const cachedFirstTurn: SettlementResult = {
        conversationId: opts.conversationId,
        submissionId: 0,
        status: "done",
        ...(currentCheckpoint.firstTurn.text !== undefined ? { text: currentCheckpoint.firstTurn.text } : {}),
        ...(currentCheckpoint.firstTurn.usage ? { usage: currentCheckpoint.firstTurn.usage } : {}),
      };
      this.#trackPipelineTask(
        this.#continueConversationPipeline({
          ...opts,
          ...(oracleBaseline ? { oracleBaseline } : {}),
          ...(currentCheckpoint ? { existingCheckpoint: currentCheckpoint } : {}),
          ...(currentCheckpoint.totalUsage ? { initialTotalUsage: currentCheckpoint.totalUsage } : {}),
          skipInitialTurn: true,
          persistCheckpoint,
          initialSubmissionId: 0,
          abortCtrl,
          firstTurnPromise: Promise.resolve(cachedFirstTurn),
        }),
      );
      return { submissionId: 0, conversationId: opts.conversationId };
    }

    const earlyBySub = new Map<number, SettlementResult>();
    this.#earlyTurnSettlements.set(opts.conversationId, earlyBySub);

    let submitted: { submissionId: number; conversationId: string };
    try {
      submitted = await this.#submitRaw({
        conversationId: opts.conversationId,
        content: opts.content,
        ...(opts.requestId ? { requestId: opts.requestId } : {}),
        ...(opts.whenBusy ? { whenBusy: opts.whenBusy } : {}),
        ...(opts.schema ? { schema: opts.schema } : {}),
      });
    } catch (error) {
      this.#pipelineActive.delete(opts.conversationId);
      this.#pipelineAborts.delete(opts.conversationId);
      this.#turnWaiters.delete(opts.conversationId);
      this.#earlyTurnSettlements.delete(opts.conversationId);
      throw error;
    }

    const early = earlyBySub.get(submitted.submissionId);
    this.#earlyTurnSettlements.delete(opts.conversationId);
    const firstTurnPromise = early
      ? Promise.resolve(early)
      : this.#waitForTurnSettlement(opts.conversationId, submitted.submissionId);

    this.#trackPipelineTask(
      this.#continueConversationPipeline({
        ...opts,
        ...(oracleBaseline ? { oracleBaseline } : {}),
        ...(currentCheckpoint ? { existingCheckpoint: currentCheckpoint } : {}),
        persistCheckpoint,
        initialSubmissionId: submitted.submissionId,
        abortCtrl,
        firstTurnPromise,
      }),
    );

    return submitted;
  }

  #trackPipelineTask(task: Promise<void>): void {
    this.#pipelineTasks.add(task);
    void task.catch(() => undefined).finally(() => {
      this.#pipelineTasks.delete(task);
    });
  }

  async #continueConversationPipeline(opts: {
    conversationId: string;
    cwd: string;
    observationCwd?: string;
    initialSubmissionId: number;
    abortCtrl: AbortController;
    firstTurnPromise: Promise<SettlementResult>;
    hasWorktree: boolean;
    worktreeMeta?: DaemonConversationWorktreeMeta;
    verifyCfg?: ResolvedVerifyConfig;
    oracleBaseline?: OracleBaselineSnapshot;
    autoCommit: boolean;
    autoMergeCfg?: CodingPipelineAutoMergeConfig;
    commitMessage?: string;
    checkpointJobId?: string;
    existingCheckpoint?: DaemonFactoryJobCheckpoint;
    checkpointAttempt?: number;
    initialTotalUsage?: AgentUsage;
    skipInitialTurn?: boolean;
    persistCheckpoint?: (patch: CheckpointPatch) => void;
  }): Promise<void> {
    const { conversationId, cwd, initialSubmissionId, abortCtrl } = opts;
    const pipeline: CodingPipelineSettlement = {};
    const cp = opts.existingCheckpoint;
    const persistCheckpoint = opts.persistCheckpoint;
    let totalUsage: AgentUsage | undefined;
    let activeWorktree = opts.worktreeMeta;
    try {
      const firstTurn = await opts.firstTurnPromise;
      totalUsage = opts.skipInitialTurn ? (opts.initialTotalUsage ?? firstTurn.usage) : firstTurn.usage;
      let lastTurn = firstTurn;

      if (firstTurn.status !== "done" || abortCtrl.signal.aborted) {
        this.#finalizePipelineSettlement(conversationId, {
          ...firstTurn,
          submissionId: initialSubmissionId,
          ...(totalUsage ? { usage: totalUsage } : {}),
          ...(opts.worktreeMeta ? { worktree: opts.worktreeMeta } : {}),
        });
        return;
      }

      if (!opts.skipInitialTurn && persistCheckpoint) {
        persistCheckpoint({
          stage: "initial_turn_done",
          firstTurn: {
            ...(firstTurn.text !== undefined ? { text: firstTurn.text } : {}),
            ...(firstTurn.usage ? { usage: firstTurn.usage } : {}),
          },
          ...(totalUsage ? { totalUsage } : {}),
        });
      }

      const alreadyMerged = Boolean(cp && stageAtLeast(cp.stage, "merged") && cp.merge);
      if (alreadyMerged && cp?.merge) {
        if (opts.verifyCfg && cp.verify) {
          pipeline.verify = {
            command: opts.verifyCfg.command,
            passed: cp.verify.phase === "Passed",
            attempts: [...(cp.verify.attempts as CodingPipelineVerifyAttempt[])],
            fixRoundsUsed: cp.verify.fixRounds,
            maxFixRounds: opts.verifyCfg.maxFixRounds,
            finalPhase: cp.verify.phase as VerifiedVerifyGatePhase,
            ...(cp.verify.oracleTampered ? { oracleTampered: true } : {}),
            ...(cp.verify.tamperedFiles ? { tamperedFiles: [...cp.verify.tamperedFiles] } : {}),
          };
        }
        if (opts.hasWorktree && opts.autoCommit && cp.commit) {
          pipeline.commit = cp.commit;
        }
        pipeline.merge = cp.merge;
        if (cp.merge.cleanedUp) {
          activeWorktree = undefined;
          this.#indexDb.setWorktree(conversationId, null);
        } else if (cp.worktree) {
          activeWorktree = cp.worktree;
          this.#indexDb.setWorktree(conversationId, cp.worktree);
        }
      } else {
        if (opts.verifyCfg) {
          const verifyBaseline = deserializeOracleBaseline(cp?.oracleBaseline) ?? opts.oracleBaseline;
          const verifyResume =
            cp && stageAtLeast(cp.stage, "initial_turn_done")
              ? cp.verify && stageAtLeast(cp.stage, "verify_repair")
                ? {
                    ...cp.verify,
                    ...(verifyBaseline ? { baseline: verifyBaseline } : {}),
                  }
                : {
                    phase: "Idle" as const,
                    fixRounds: 0,
                    attempts: [],
                    ...(verifyBaseline ? { baseline: verifyBaseline } : {}),
                  }
              : undefined;
          const verifyResult = await runVerifyFixLoop({
          cwd,
          config: opts.verifyCfg,
          ...(opts.worktreeMeta?.baseRef ? { baseRef: opts.worktreeMeta.baseRef } : {}),
          ...(verifyBaseline ? { baseline: verifyBaseline } : {}),
          ...(verifyResume ? { resume: verifyResume } : {}),
          ...(persistCheckpoint
            ? {
                onCheckpoint: (verifyState) => {
                  persistCheckpoint({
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
                    ...(totalUsage ? { totalUsage } : {}),
                  });
                },
              }
            : {}),
          signal: abortCtrl.signal,
          requestFix: async (repairPrompt, _attempt, round) => {
            if (abortCtrl.signal.aborted || this.#closing) return false;
            const earlyBySub = new Map<number, SettlementResult>();
            this.#earlyTurnSettlements.set(conversationId, earlyBySub);
            let fixSub: { submissionId: number; conversationId: string };
            try {
              fixSub = await this.#submitRaw({
                conversationId,
                content: repairPrompt,
                requestId: `${conversationId}:a${opts.checkpointAttempt ?? 0}:fix:${round}:${randomUUID().slice(0, 8)}`,
              });
            } catch {
              this.#earlyTurnSettlements.delete(conversationId);
              return false;
            }
            const earlyFix = earlyBySub.get(fixSub.submissionId);
            this.#earlyTurnSettlements.delete(conversationId);
            if (abortCtrl.signal.aborted || this.#closing) return false;
            const repairTurn = earlyFix ?? await this.#waitForTurnSettlement(conversationId, fixSub.submissionId);
            totalUsage = mergeAgentUsage(totalUsage, repairTurn.usage);
            lastTurn = repairTurn;
            return repairTurn.status === "done";
          },
        });
        pipeline.verify = verifyResult;

        if (!verifyResult.passed) {
          if (verifyResult.oracleTampered) {
            void this.#sendAlertNotification({
              title: "Verify oracle tampering detected",
              body: `${conversationId}: ${verifyResult.tamperedFiles?.join(", ") || "protected test files modified"}`,
              category: "factory.oracle",
              urgency: "critical",
              glyph: "󰀦",
            });
          }
          if (verifyResult.oracleTampered || !abortCtrl.signal.aborted) {
            await recordPipelineObservations({
              cwd: opts.worktreeMeta?.gitRoot ?? opts.observationCwd ?? cwd,
              agentDir: this.paths.agentDir,
              pipeline,
              sessionId: conversationId,
            }).catch(() => undefined);
          }
          const lastAttempt = verifyResult.attempts[verifyResult.attempts.length - 1];
          const detail = lastAttempt?.outputTail
            ? `\n${lastAttempt.outputTail.slice(-1000)}`
            : "";
          const oracleNote = verifyResult.oracleTampered
            ? ` [oracle tampered: ${verifyResult.tamperedFiles?.join(", ") || "protected tests"}]`
            : "";
          const error = abortCtrl.signal.aborted
            ? "Verification aborted"
            : `Verification command "${verifyResult.command}" failed after ${verifyResult.fixRoundsUsed} repair round(s) (exit ${lastAttempt?.exitCode ?? 1})${oracleNote}${detail}`;
          this.#finalizePipelineSettlement(conversationId, {
            conversationId,
            submissionId: initialSubmissionId,
            status: "unanswered",
            reason: abortCtrl.signal.aborted ? "aborted" : "verify_failed",
            error,
            ...(lastTurn.text ? { text: lastTurn.text } : {}),
            ...(totalUsage ? { usage: totalUsage } : {}),
            pipeline,
            ...(opts.worktreeMeta ? { worktree: opts.worktreeMeta } : {}),
          });
          return;
        }
      }

      if (opts.hasWorktree && opts.autoCommit) {
        if (cp && stageAtLeast(cp.stage, "committed") && cp.commit) {
          pipeline.commit = cp.commit;
        } else {
          pipeline.commit = await this.#worktrees.commitAll(conversationId, {
            ...(opts.commitMessage ? { message: opts.commitMessage } : {}),
          });
          persistCheckpoint?.({
            stage: "committed",
            commit: pipeline.commit,
            ...(totalUsage ? { totalUsage } : {}),
          });
        }
      }

      if (opts.hasWorktree && opts.autoMergeCfg) {
        const cpCfg = this.#resolveCodingPipelineDefaultsForCwd(
          opts.worktreeMeta?.gitRoot ?? opts.observationCwd ?? cwd,
        );
        const shouldVerifyAfterMerge =
          Boolean(opts.verifyCfg) &&
          cpCfg.verifyAfterMerge !== false &&
          opts.autoMergeCfg.verifyAfterMerge !== false;
        const mergeRes = await this.#worktrees.merge(conversationId, {
          ...(opts.autoMergeCfg.strategy ? { strategy: opts.autoMergeCfg.strategy } : {}),
          ...(opts.autoMergeCfg.cleanup !== undefined ? { cleanup: opts.autoMergeCfg.cleanup } : {}),
          ...(opts.autoMergeCfg.deleteBranch !== undefined ? { deleteBranch: opts.autoMergeCfg.deleteBranch } : {}),
          parkOnDirtyParent:
            opts.autoMergeCfg.parkOnDirtyParent ?? cpCfg.parkOnDirtyParent ?? true,
          autoCommit: true,
          autoRebase: opts.autoMergeCfg.autoRebase ?? cpCfg.autoRebase ?? false,
          ...(opts.autoMergeCfg.commitMessage ?? opts.commitMessage
            ? { commitMessage: opts.autoMergeCfg.commitMessage ?? opts.commitMessage }
            : {}),
          ...(shouldVerifyAfterMerge && opts.verifyCfg
            ? {
                verify: {
                  command: opts.verifyCfg.command,
                  timeoutMs: opts.verifyCfg.timeoutMs,
                  maxOutputChars: opts.verifyCfg.maxOutputChars,
                  sandbox: opts.verifyCfg.sandbox,
                  allowNetwork: opts.verifyCfg.allowNetwork,
                  ...(opts.verifyCfg.envAllowlist ? { envAllowlist: opts.verifyCfg.envAllowlist } : {}),
                  signal: abortCtrl.signal,
                },
                onlyWhenBaseMoved: true,
              }
            : {}),
        });
        pipeline.merge = mergeRes;
        activeWorktree = this.#updateWorktreeParkState(
          conversationId,
          activeWorktree,
          mergeRes,
          false,
        );
        persistCheckpoint?.({
          stage: "merged",
          merge: mergeRes,
          ...(activeWorktree ? { worktree: activeWorktree } : {}),
          ...(totalUsage ? { totalUsage } : {}),
        });
        if (mergeRes.parked && mergeRes.parkReason === "post_merge_verify_failed") {
          void this.#sendAlertNotification({
            title: "Post-merge verification failed",
            body: `${conversationId}: ${mergeRes.branch} -> ${mergeRes.targetBranch} (worktree parked)`,
            category: "factory.merge_parked",
            urgency: "critical",
            glyph: "󰘬",
          });
        }
      }
      }

      const hasPipelineData = Boolean(pipeline.verify || pipeline.commit || pipeline.merge);
      if (hasPipelineData && !this.#closing && !abortCtrl.signal.aborted) {
        await recordPipelineObservations({
          cwd: opts.worktreeMeta?.gitRoot ?? opts.observationCwd ?? cwd,
          agentDir: this.paths.agentDir,
          pipeline,
          sessionId: conversationId,
        });
      }
      this.#finalizePipelineSettlement(conversationId, {
        ...lastTurn,
        submissionId: initialSubmissionId,
        ...(totalUsage ? { usage: totalUsage } : {}),
        ...(hasPipelineData ? { pipeline } : {}),
        ...(activeWorktree ? { worktree: activeWorktree } : {}),
      });
    } catch (error) {
      const hasPartialPipeline = Boolean(pipeline.verify || pipeline.commit || pipeline.merge);
      this.#finalizePipelineSettlement(conversationId, {
        conversationId,
        submissionId: initialSubmissionId,
        status: "unanswered",
        reason: abortCtrl.signal.aborted ? "aborted" : "error",
        error: error instanceof Error ? error.message : String(error),
        ...(totalUsage ? { usage: totalUsage } : {}),
        ...(hasPartialPipeline ? { pipeline } : {}),
        ...(activeWorktree ? { worktree: activeWorktree } : {}),
      });
    }
  }

  async deleteConversation(idOrPrefix: string): Promise<DaemonDeleteConversationResult> {
    const summary = this.#indexDb.resolve(idOrPrefix);
    if (!summary) return { deleted: false };
    this.#pipelineAborts.get(summary.id)?.abort();
    this.#pipelineActive.delete(summary.id);
    this.#pipelineAborts.delete(summary.id);
    const hadQuestionAborts = (this.#questionAborts.get(summary.id)?.size ?? 0) > 0;
    for (const controller of this.#questionAborts.get(summary.id) ?? []) controller.abort();
    const cancelPrompts = () => {
      for (const [promptId, entry] of [...this.#pendingUiPrompts]) {
        if (entry.conversationId === summary.id) this.#cancelUiPrompt(promptId);
      }
    };
    cancelPrompts();
    this.#wakeAllTurnWaiters(summary.id, {
      conversationId: summary.id,
      submissionId: 0,
      status: "unanswered",
      reason: "deleted",
      error: "Conversation deleted",
    });
    const shard = await this.#ensureShard(summary.shardId);
    let res: { deleted: boolean };
    try {
      res = await shard.deleteConversation(summary.id);
    } finally {
      cancelPrompts();
    }
    this.#indexDb.remove(summary.id);
    this.#lastSettlement.delete(summary.id);
    this.#uiStateByConversation.delete(summary.id);
    this.#childActorHopByConv.delete(summary.id);
    await this.#cleanupExternalAgentsForParent(summary.id, hadQuestionAborts);
    for (const [key, approval] of [...this.#pendingApprovals]) {
      if (approval.conversationId === summary.id) this.#pendingApprovals.delete(key);
    }
    const waiters = this.#waiters.get(summary.id);
    if (waiters) {
      this.#waiters.delete(summary.id);
      const settled: SettlementResult = {
        conversationId: summary.id,
        submissionId: 0,
        status: "unanswered",
        reason: "deleted",
        error: "Conversation deleted",
      };
      for (const resolve of waiters) resolve(settled);
    }
    return { deleted: res.deleted, conversationId: summary.id };
  }

  waitForSettlement(id: string, timeoutMs?: number): Promise<SettlementResult> {
    const summary = this.#indexDb.resolve(id);
    const targetId = summary?.id ?? id;
    const cached = this.#lastSettlement.get(targetId);
    if (cached && summary && summary.status !== "running" && summary.status !== "sleeping" && summary.status !== "waiting") {
      return Promise.resolve(cached);
    }
    if (
      summary &&
      (summary.status === "completed" || summary.status === "failed" || summary.status === "stopped")
    ) {
      return Promise.resolve({
        conversationId: targetId,
        submissionId: 0,
        status: summary.status === "completed" ? "done" : "unanswered",
        ...(summary.status !== "completed"
          ? { reason: summary.status === "stopped" ? "aborted" : "error" }
          : {}),
        ...(summary.lastError ? { error: summary.lastError } : {}),
        usage: summary.usage,
        ...(summary.worktree ? { worktree: summary.worktree } : {}),
      });
    }
    if (this.#closing) {
      return Promise.resolve({
        conversationId: targetId,
        submissionId: 0,
        status: "unanswered",
        reason: "shutdown",
        error: "Fabric daemon is shutting down",
      });
    }
    return new Promise<SettlementResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (result: SettlementResult) => {
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      let set = this.#waiters.get(targetId);
      if (!set) {
        set = new Set();
        this.#waiters.set(targetId, set);
      }
      set.add(done);
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          set?.delete(done);
          reject(new Error(`Timed out waiting for conversation ${targetId} after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
      }
    });
  }

  async status(): Promise<DaemonStatusSnapshot> {
    const shardStatuses = await Promise.all([...this.#shards.values()].map((s) => s.status()));
    shardStatuses.sort((a, b) => a.shardId - b.shardId);
    const totalRssBytes = shardStatuses.reduce(
      (sum, s) => sum + (s.inProcess ? 0 : s.rssBytes),
      process.memoryUsage().rss,
    );
    let activeConversations = shardStatuses.reduce((sum, s) => sum + s.activeConversations, 0);
    for (const entry of this.#externalAgents.values()) {
      if (!entry.settled) activeConversations++;
    }
    return {
      pid: process.pid,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      buildHash: this.paths.buildHash,
      socketPath: this.paths.socketPath,
      stateDir: this.paths.stateDir,
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      connectedClients: this.#clients.size,
      maxShards: this.maxShards,
      totalConversations: this.#indexDb.totalCount() + this.#externalAgents.size,
      activeConversations,
      totalRssBytes,
      shards: shardStatuses,
      factory: this.#factoryEngine.status(),
    };
  }

  #resolveParentDepth(parentMeta: DaemonConversationMeta): number {
    if (typeof parentMeta.lineage?.depth === "number" && Number.isSafeInteger(parentMeta.lineage.depth)) {
      return parentMeta.lineage.depth;
    }
    let depth = 0;
    const seen = new Set<string>([parentMeta.externalId]);
    let cursor = parentMeta.parentId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      depth += 1;
      cursor = this.#indexDb.get(cursor)?.parentId;
    }
    return depth;
  }

  async #runFactoryPromptJob(
    job: DaemonFactoryJob,
  ): Promise<{ conversationId?: string; result: unknown; costUsd?: number }> {
    const payload = job.payload;
    const text =
      typeof payload.task === "string"
        ? payload.task
        : typeof payload.prompt === "string"
          ? payload.prompt
          : "";
    if (!text.trim()) throw new Error(`Factory job ${job.id} missing task/prompt`);
    sanitizeVerifyInput(payload.verify);
    sanitizeAutoMergeInput(payload.autoMerge);

    const existingCp = this.#factoryEngine.getJobCheckpoint(job.id);
    const worktreeExists = Boolean(existingCp?.worktree?.path && fs.existsSync(existingCp.worktree.path));
    const resumable = canResumeCheckpoint(existingCp, {
      worktreeExists,
      conversationId: job.conversationId ?? existingCp?.conversationId,
    });

    let resumedWorktree = false;
    let activeCheckpoint: DaemonFactoryJobCheckpoint | undefined;
    if (resumable && existingCp) {
      resumedWorktree = true;
      activeCheckpoint = buildCheckpoint(existingCp, {
        resumable: false,
        attempt: job.attempts,
      });
      this.#factoryEngine.updateJobCheckpoint(job.id, activeCheckpoint);
    } else if (existingCp?.resumable && !resumable) {
      this.#factoryEngine.updateJobCheckpoint(job.id, null);
    }

    const conversationId = resumable && existingCp ? existingCp.conversationId : `job:${job.id}`;
    const alreadyMergedCleanedUp = Boolean(
      resumedWorktree && existingCp?.stage === "merged" && existingCp.merge?.cleanedUp === true,
    );
    const shouldWorktree =
      alreadyMergedCleanedUp
        ? false
        : payload.worktree === true
          ? true
          : payload.worktree === false
            ? false
            : await isGitRepository(job.cwd);

    let effectiveCwd = job.cwd;
    let worktreeMeta: DaemonConversationWorktreeMeta | undefined;
    let createdFreshWorktree = false;
    if (shouldWorktree) {
      let existingLease = this.#resolveWorktreeLease(conversationId);
      if (!existingLease && resumedWorktree && existingCp?.worktree) {
        const rehydrated = this.#worktrees.rehydrateLease(conversationId, existingCp.worktree);
        if (rehydrated) existingLease = { conversationId, lease: rehydrated };
      }
      if (existingLease && job.attempts > 0 && !resumedWorktree) {
        // A retry starts from a clean base; the prior attempt's worktree and branch are stale.
        const cleaned = await this.#worktrees.cleanup(conversationId, true).catch(() => false);
        if (cleaned || !fs.existsSync(existingLease.lease.path)) {
          this.#indexDb.setWorktree(conversationId, null);
          existingLease = undefined;
        }
      } else if (!existingLease && job.attempts > 0 && !resumedWorktree) {
        const staleMeta = this.#indexDb.get(conversationId)?.worktree ?? existingCp?.worktree;
        if (staleMeta) {
          this.#indexDb.setWorktree(conversationId, null);
          if (staleMeta.backend !== "ovnfs") {
            await removeWorktree(staleMeta.gitRoot, staleMeta.path, staleMeta.branch, {
              skipMountCheck: true,
            }).catch(() => undefined);
          }
        }
      }
      const startPoint = existingLease ? undefined : await this.#resolveJobStartPoint(job);
      const lease =
        existingLease?.lease ??
        (await this.#worktrees.create(
          conversationId,
          job.cwd,
          typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : `job-${job.id.slice(4, 12)}`,
          false,
          { ...this.#worktreeDefaults, ...(startPoint ? { startPoint } : {}) },
        ));
      if (!existingLease) {
        createdFreshWorktree = true;
      }
      const leasedMeta = leaseToWorktreeMeta(lease);
      worktreeMeta =
        resumedWorktree && existingCp?.worktree
          ? {
              ...leasedMeta,
              ...(existingCp.worktree.baseRef ? { baseRef: existingCp.worktree.baseRef } : {}),
              ...(existingCp.worktree.parkReason !== undefined ? { parkReason: existingCp.worktree.parkReason } : {}),
              ...(existingCp.worktree.parkedAt !== undefined ? { parkedAt: existingCp.worktree.parkedAt } : {}),
            }
          : leasedMeta;
      effectiveCwd = lease.cwd;
      const setupCmd =
        typeof payload.worktreeSetup === "string" && payload.worktreeSetup.trim()
          ? payload.worktreeSetup.trim()
          : this.#worktreeDefaults.setup;
      if (!existingLease && !(resumedWorktree && existingCp?.worktreeSetupDone) && setupCmd) {
        try {
          await this.#worktrees.setup(conversationId, setupCmd);
        } catch (error) {
          await this.#worktrees.cleanup(conversationId, true).catch(() => undefined);
          throw error;
        }
      }
    }

    let conversation: DaemonConversationSummary;
    try {
      let effectiveText = text;
      if (payload.seed === "context-pack" && job.rootId) {
        try {
          const { shard: rootShard } = await this.#shardForConversation(job.rootId);
          const entriesRes = await rootShard.entries({
            conversationId: job.rootId,
            limit: 40,
            order: "descending",
          });
          effectiveText = contextPackFromDaemonEntries([...entriesRes.items].reverse(), text);
        } catch {
          // Best-effort root context pack: fall back to raw job text.
        }
      }
      effectiveText = this.#applyUpstreamDagHandoff(job, effectiveText);

      const { verifyCfg, autoMergeCfg } = this.#resolveJobPipelinePolicy(
        payload,
        effectiveCwd,
        worktreeMeta?.gitRoot ?? job.repoRoot ?? existingCp?.worktree?.gitRoot ?? job.cwd,
      );
      const autoCommit = (worktreeMeta || alreadyMergedCleanedUp)
        ? payload.autoCommit !== false
        : false;
      const commitMessage =
        typeof payload.commitMessage === "string" && payload.commitMessage.trim()
          ? payload.commitMessage.trim()
          : undefined;

      const selection = await this.#resolveModelSelection(payload, this.#factoryDefaultModel);
      const attemptModel = selection.model
        ? pickAttemptModel(selection.model, selection.fallbackModels, job.attempts)
        : job.attempts > 0 && selection.fallbackModels.length > 0
          ? selection.fallbackModels[Math.min(job.attempts, selection.fallbackModels.length) - 1]
          : undefined;
      const effectiveSkills = payload.skills !== undefined ? payload.skills : this.#factoryDefaultSkills;
      const skillsLaunch = await this.#resolveSkillsLaunch(effectiveSkills, effectiveCwd);
      const systemPromptParts = [
        typeof payload.systemPrompt === "string" ? payload.systemPrompt.trim() : "",
        skillsLaunch?.systemPrompt ?? "",
      ].filter(Boolean);
      const effectiveSystemPrompt = systemPromptParts.length > 0 ? systemPromptParts.join("\n\n") : undefined;

      const resolvedProjectRoot = worktreeMeta?.gitRoot ?? existingCp?.worktree?.gitRoot;
      conversation = await this.createConversation({
        id: conversationId,
        kind: job.kind === "agent" ? "agent" : "session",
        name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : `job-${job.id.slice(4, 12)}`,
        cwd: effectiveCwd,
        ...(resolvedProjectRoot ? { projectRoot: resolvedProjectRoot } : {}),
        ...(job.rootId ? { rootId: job.rootId } : {}),
        ...(attemptModel ? { model: attemptModel } : {}),
        ...(payload.modelMatch === "exact" || payload.modelMatch === "fallback" ? { modelMatch: payload.modelMatch } : {}),
        ...(selection.thinking ? { thinking: selection.thinking } : {}),
        ...(skillsLaunch ? { childSkills: skillsLaunch.childSkills } : {}),
        bashSandbox: this.#shardRuntime.bashSandbox ?? "auto",
        ...(Array.isArray(payload.tools)
          ? { tools: payload.tools.filter((t): t is string => typeof t === "string") }
          : {}),
        ...(effectiveSystemPrompt ? { systemPrompt: effectiveSystemPrompt } : {}),
        ...(typeof payload.maxTurns === "number" ? { maxTurns: payload.maxTurns } : {}),
        fullCodeMode: true,
        updateIfExists: true,
        ...(worktreeMeta ? { worktree: worktreeMeta } : {}),
      });
      if (alreadyMergedCleanedUp) {
        this.#indexDb.setWorktree(conversation.id, null);
      }
      this.#factoryStore.markJobRunning(job.id, conversation.id);
      const requestId = `${job.id}:a${job.attempts}:${randomUUID().slice(0, 8)}`;
      if (verifyCfg || alreadyMergedCleanedUp || (worktreeMeta && (autoCommit || autoMergeCfg))) {
        await this.#startConversationWithPipeline({
          conversationId: conversation.id,
          cwd: effectiveCwd,
          observationCwd: resolvedProjectRoot ?? job.cwd,
          content: effectiveText,
          requestId,
          hasWorktree: Boolean(worktreeMeta) || alreadyMergedCleanedUp,
          autoCommit,
          checkpointJobId: job.id,
          checkpointAttempt: job.attempts,
          ...(activeCheckpoint ? { existingCheckpoint: activeCheckpoint } : {}),
          ...(worktreeMeta ? { worktreeMeta } : {}),
          ...(verifyCfg ? { verifyCfg } : {}),
          ...(autoMergeCfg ? { autoMergeCfg } : {}),
          ...(commitMessage ? { commitMessage } : {}),
        });
      } else {
        await this.#submitRaw({ conversationId: conversation.id, content: effectiveText, requestId });
      }
    } catch (error) {
      if (createdFreshWorktree) {
        await this.#worktrees.cleanup(conversationId, true).catch(() => undefined);
        if (this.#indexDb.get(conversationId)?.worktree) {
          this.#indexDb.setWorktree(conversationId, null);
        }
      }
      throw error;
    }
    const settled = await this.waitForSettlement(conversation.id);
    const costUsd =
      typeof settled.usage?.cost === "number" && Number.isFinite(settled.usage.cost) && settled.usage.cost > 0
        ? settled.usage.cost
        : undefined;
    if (settled.status !== "done") {
      const err = new Error(settled.error ?? `Factory job ${job.id} ended ${settled.status}`) as Error & {
        costUsd?: number;
      };
      if (costUsd !== undefined) err.costUsd = costUsd;
      throw err;
    }
    const finalWorktree =
      settled.worktree ??
      (settled.pipeline?.merge?.cleanedUp ? undefined : this.#indexDb.get(conversation.id)?.worktree);
    return {
      conversationId: conversation.id,
      ...(costUsd !== undefined ? { costUsd } : {}),
      result: {
        conversationId: conversation.id,
        text: settled.text ?? "",
        ...(settled.structured !== undefined ? { structured: settled.structured } : {}),
        ...(settled.usage ? { usage: settled.usage } : {}),
        ...(settled.pipeline ? { pipeline: settled.pipeline } : {}),
        ...(finalWorktree ? { worktree: finalWorktree } : {}),
      },
    };
  }

  async #runFactoryActorTurn(
    actor: DaemonFactoryActor,
    job: DaemonFactoryJob,
  ): Promise<{ conversationId?: string; result: unknown; costUsd?: number }> {
    const conversationId = `actor:${actor.id}`;
    const def = actor.definition;
    const selection = await this.#resolveModelSelection(
      { model: def.model, thinking: def.thinking },
      this.#factoryDefaultModel,
    );
    const attemptModel = selection.model
      ? pickAttemptModel(selection.model, selection.fallbackModels, job.attempts)
      : undefined;
    const effectiveSkills = def.skills !== undefined ? def.skills : this.#factoryDefaultSkills;
    const skillsLaunch = await this.#resolveActorSkillsLaunch(actor, effectiveSkills);
    const effectiveSystemPrompt = [def.instructions, skillsLaunch?.systemPrompt ?? ""].filter(Boolean).join("\n\n");
    const conversation = await this.createConversation({
      id: conversationId,
      kind: "actor",
      name: actor.name,
      cwd: actor.cwd,
      ...(actor.meshRoot ? { meshRoot: actor.meshRoot } : {}),
      ...(attemptModel ? { model: attemptModel } : {}),
      ...(selection.thinking ? { thinking: selection.thinking } : {}),
      ...(def.tools ? { tools: def.tools } : {}),
      ...(skillsLaunch ? { childSkills: skillsLaunch.childSkills } : {}),
      ...(def.extensions !== undefined ? { piExtensionsEnabled: def.extensions } : {}),
      ...(def.maxTurns !== undefined ? { maxTurns: def.maxTurns } : {}),
      systemPrompt: effectiveSystemPrompt,
      fullCodeMode: true,
      recursive: true,
      updateIfExists: true,
    });
    this.#factoryStore.markJobRunning(job.id, conversation.id);
    const message = typeof job.payload.message === "string" ? job.payload.message : "";
    const rawContent =
      job.payload.data !== undefined
        ? `${message}\n\n[Actor Event Data]\n${JSON.stringify(job.payload.data, null, 2)}`
        : message;
    const content = this.#applyUpstreamDagHandoff(job, rawContent);
    const requestId = `${job.id}:a${job.attempts}:${randomUUID().slice(0, 8)}`;
    const rawHop = job.payload.hopDepth;
    const hopDepth = typeof rawHop === "number" && Number.isFinite(rawHop) && rawHop > 0 ? Math.trunc(rawHop) : 0;
    this.#activeActorTurnByConv.set(conversation.id, { actorId: actor.id, hopDepth });
    let settled: SettlementResult;
    try {
      await this.submit({ conversationId: conversation.id, content, requestId, whenBusy: "followUp" });
      settled = await this.waitForSettlement(conversation.id, def.timeoutMs);
    } finally {
      this.#activeActorTurnByConv.delete(conversation.id);
    }
    const costUsd =
      typeof settled.usage?.cost === "number" && Number.isFinite(settled.usage.cost) && settled.usage.cost > 0
        ? settled.usage.cost
        : undefined;
    if (settled.status !== "done") {
      const err = new Error(settled.error ?? `Actor ${actor.name} turn ended ${settled.status}`) as Error & {
        costUsd?: number;
      };
      if (costUsd !== undefined) err.costUsd = costUsd;
      throw err;
    }
    return {
      conversationId: conversation.id,
      ...(costUsd !== undefined ? { costUsd } : {}),
      result: {
        actorId: actor.id,
        actorName: actor.name,
        conversationId: conversation.id,
        text: settled.text ?? "",
        ...(settled.structured !== undefined ? { structured: settled.structured } : {}),
        ...(settled.usage ? { usage: settled.usage } : {}),
      },
    };
  }

  /** Resolve alias/near-miss model selectors against shard 0's catalog; unresolvable selectors pass through. */
  async #resolveModelSelection(input: {
    model?: unknown;
    modelMatch?: unknown;
    thinking?: unknown;
    fallbackModels?: unknown;
  }, defaultSelector?: string): Promise<{ model?: string; thinking?: DaemonCreateConversationParams["thinking"]; fallbackModels: string[] }> {
    const explicitFallbacks = Array.isArray(input.fallbackModels)
      ? input.fallbackModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      : undefined;
    const explicitSelector = typeof input.model === "string" ? input.model.trim() : "";
    const thinking = typeof input.thinking === "string" ? (input.thinking as DaemonCreateConversationParams["thinking"]) : undefined;
    if (input.modelMatch === "exact" && !explicitSelector) {
      throw new Error("modelMatch 'exact' requires an explicit provider/modelId model");
    }
    const selector = explicitSelector || defaultSelector || "";
    if (!selector) return { ...(thinking ? { thinking } : {}), fallbackModels: explicitFallbacks ?? [] };
    try {
      const available = (await (await this.#ensureShard(0)).listModels()).map((m) => ({
        provider: m.provider,
        id: m.id,
        name: m.name,
      }));
      const modelMatch = input.modelMatch === "exact" || input.modelMatch === "fallback" ? input.modelMatch : undefined;
      const selection = resolveDaemonModelSelection({
        selector,
        ...(modelMatch ? { modelMatch } : {}),
        ...(thinking ? { explicitThinking: thinking as any } : {}),
        ...(explicitFallbacks ? { explicitFallbacks } : {}),
        aliases: this.#shardRuntime.modelAliases,
        available,
      });
      return {
        model: selection.model,
        ...(selection.thinking ? { thinking: selection.thinking as DaemonCreateConversationParams["thinking"] } : {}),
        fallbackModels: selection.fallbackModels,
      };
    } catch (error) {
      // An exact request must never silently degrade to a pass-through selector.
      if (input.modelMatch === "exact") throw error;
      return { model: selector, ...(thinking ? { thinking } : {}), fallbackModels: explicitFallbacks ?? [] };
    }
  }

  #evictActorSkillsCache(actorId: string): void {
    const prefix = `${actorId}:`;
    for (const key of this.#actorSkillsCache.keys()) {
      if (key.startsWith(prefix)) this.#actorSkillsCache.delete(key);
    }
  }

  #sanitizeActorUpsertParams(params: DaemonFactoryActorUpsertParams): DaemonFactoryActorUpsertParams {
    const def = params.definition;
    if (!def || typeof def !== "object" || Array.isArray(def) || def.skills === undefined) {
      return params;
    }
    const cleanSkills = sanitizeFactorySkillsInput(def.skills, "actor.definition.skills");
    assertKnownSkillPack(cleanSkills, this.#knownSkillPackNames, "actor.definition.skills");
    return {
      ...params,
      definition: {
        ...def,
        ...(cleanSkills !== undefined ? { skills: cleanSkills } : {}),
      },
    };
  }

  async #getDiscoveredSkillPaths(): Promise<readonly string[]> {
    if (this.#cachedDiscoveredSkillPaths !== undefined) {
      return this.#cachedDiscoveredSkillPaths;
    }
    try {
      const res = await (await this.#ensureShard(0)).listResources();
      this.#cachedDiscoveredSkillPaths = [...(res.skillPaths ?? [])];
      return this.#cachedDiscoveredSkillPaths;
    } catch {
      return [];
    }
  }

  /** Named selector -> preload prompt block and explicit child catalog (undefined when no `skills` option). */
  async #resolveSkillsLaunch(
    skills: unknown,
    cwd: string,
  ): Promise<{ systemPrompt?: string; childSkills: { catalog: string[]; noSkills?: boolean } } | undefined> {
    if (skills === undefined) return undefined;
    const skillPaths = await this.#getDiscoveredSkillPaths();
    const launch = resolveDaemonChildSkills({
      skills,
      packs: this.#skillPacks,
      skillPaths,
      cwd,
      agentDir: this.paths.agentDir,
      ...(this.#skillHomeDir ? { homeDir: this.#skillHomeDir } : {}),
    });
    if (!launch) return undefined;
    return {
      ...(launch.preload ? { systemPrompt: launch.preload } : {}),
      childSkills: { catalog: [...launch.catalog], ...(launch.catalog.length === 0 ? { noSkills: true } : {}) },
    };
  }

  async #resolveActorSkillsLaunch(
    actor: DaemonFactoryActor,
    effectiveSkills: FabricSkillSelectionInput | undefined,
  ): Promise<{ systemPrompt?: string; childSkills: { catalog: string[]; noSkills?: boolean } } | undefined> {
    if (effectiveSkills === undefined) return undefined;
    // Keyed without updatedAt because updateActorState/updateActorCursor mutate updated_at every turn.
    const cacheKey = `${actor.id}:${actor.cwd}:${JSON.stringify(effectiveSkills)}`;
    if (this.#actorSkillsCache.has(cacheKey)) {
      const hit = this.#actorSkillsCache.get(cacheKey);
      this.#actorSkillsCache.delete(cacheKey);
      this.#actorSkillsCache.set(cacheKey, hit);
      return hit;
    }
    const resolved = await this.#resolveSkillsLaunch(effectiveSkills, actor.cwd);
    this.#evictActorSkillsCache(actor.id);
    while (this.#actorSkillsCache.size >= 256) {
      const oldest = this.#actorSkillsCache.keys().next().value;
      if (oldest === undefined) break;
      this.#actorSkillsCache.delete(oldest);
    }
    this.#actorSkillsCache.set(cacheKey, resolved);
    return resolved;
  }

  #applyUpstreamDagHandoff(job: DaemonFactoryJob, text: string): string {
    if (!job.dependsOn?.length || job.payload.injectUpstream === false) {
      return text;
    }
    return buildUpstreamDagHandoff(job, this.#upstreamEntries(job), text);
  }

  #upstreamEntries(job: DaemonFactoryJob): DaemonDagUpstreamEntry[] {
    return (job.dependsOn ?? []).map((depId) => {
      const depJob = this.#factoryStore.getJob(depId);
      return {
        jobId: depId,
        job: depJob,
        fallbackWorktree: depJob?.conversationId
          ? this.#indexDb.get(depJob.conversationId)?.worktree
          : undefined,
      };
    });
  }

  /** Git ref a chained job's worktree should start from, preserving unmerged ovnfs upstream branches first. */
  async #resolveJobStartPoint(job: DaemonFactoryJob): Promise<string | undefined> {
    const upstreams = this.#upstreamEntries(job);
    const explicitBaseRef = typeof job.payload.baseRef === "string" && job.payload.baseRef.trim() !== "";
    const baseJobId =
      typeof job.payload.baseJobId === "string" && job.payload.baseJobId.trim() ? job.payload.baseJobId.trim() : undefined;
    // An explicit baseJobId is honored even when it is not a dependency; baseRef and chainWorktree:false still win.
    const useBaseJob = baseJobId !== undefined && !explicitBaseRef && job.payload.chainWorktree !== false;
    if (useBaseJob && !upstreams.some((entry) => entry.jobId === baseJobId)) {
      const baseJob = this.#factoryStore.getJob(baseJobId);
      if (!baseJob) throw new Error(`Unknown baseJobId: ${baseJobId}`);
      upstreams.push({
        jobId: baseJobId,
        job: baseJob,
        fallbackWorktree: baseJob.conversationId ? this.#indexDb.get(baseJob.conversationId)?.worktree : undefined,
      });
    }
    if (upstreams.length === 0 && !explicitBaseRef) return undefined;
    const targetGitRoot = await gitToplevel(job.cwd);
    if (!targetGitRoot) {
      if (useBaseJob) throw new Error(`baseJobId ${baseJobId} cannot be chained: ${job.cwd} is not inside a git repository`);
      return undefined;
    }
    for (const entry of upstreams) {
      const wt = entry.fallbackWorktree;
      if (wt?.backend !== "ovnfs" || !wt.path || !fs.existsSync(wt.path)) continue;
      try {
        await preserveOvnfsBranch(wt.gitRoot, wt.path, wt.branch, wt.baseRef, { force: true });
      } catch {
        // Best-effort: fall through to whatever ref already exists.
      }
    }
    const startPoint = resolveUpstreamWorktreeStartPoint({ job, upstreams, targetGitRoot });
    if (startPoint?.startsWith("refs/heads/") && !(await gitRefExists(targetGitRoot, startPoint))) {
      if (useBaseJob) {
        throw new Error(`baseJobId ${baseJobId} branch ${startPoint} no longer exists in ${targetGitRoot}`);
      }
      // The upstream was merged and its branch deleted: start from HEAD instead.
      return undefined;
    }
    if (useBaseJob && !startPoint) {
      // An explicit baseJobId must never silently degrade to HEAD.
      throw new Error(
        `baseJobId ${baseJobId} has no worktree branch to start from in ${targetGitRoot} ` +
          "(it ran with worktree:false, in another repository, or has not produced a worktree yet)",
      );
    }
    return startPoint;
  }

  #updateWorktreeParkState(
    conversationId: string,
    fallbackMeta: DaemonConversationWorktreeMeta | undefined,
    mergeRes: AgentWorktreeMergeResult,
    dryRun = false,
  ): DaemonConversationWorktreeMeta | undefined {
    if (dryRun) return fallbackMeta;
    const jobId = conversationId.startsWith("job:") ? conversationId.slice(4) : undefined;
    if (jobId) {
      if (mergeRes.merged) {
        this.#factoryStore.setJobMergeOutcome(jobId, "merged");
      } else if (mergeRes.parked) {
        this.#factoryStore.setJobMergeOutcome(jobId, "parked");
      }
    }
    const existingMeta = this.#indexDb.get(conversationId)?.worktree ?? fallbackMeta;
    if (mergeRes.cleanedUp) {
      this.#indexDb.setWorktree(conversationId, null);
      if (mergeRes.merged) {
        this.#factoryEngine.emitExternalEvent({
          topic: "factory.worktree.merged",
          source: "server",
          ...(jobId ? { jobId } : {}),
          conversationId,
          ...(existingMeta?.gitRoot ? { cwd: existingMeta.gitRoot } : {}),
          payload: {
            conversationId,
            ...(jobId ? { jobId } : {}),
            branch: mergeRes.branch,
            targetBranch: mergeRes.targetBranch,
            strategy: mergeRes.strategy,
            cleanedUp: true,
            ...(mergeRes.commitSha ? { commitSha: mergeRes.commitSha } : {}),
            ...(mergeRes.targetHead ? { targetHead: mergeRes.targetHead } : {}),
          },
        });
      }
      return undefined;
    }
    let current = existingMeta;
    if (!current) return undefined;
    if (mergeRes.rebased && mergeRes.rebasedOnto && current.baseRef !== mergeRes.rebasedOnto) {
      current = { ...current, baseRef: mergeRes.rebasedOnto };
      this.#indexDb.setWorktree(conversationId, current);
    }
    if (mergeRes.parked && mergeRes.parkReason) {
      const next: DaemonConversationWorktreeMeta = {
        ...current,
        parkReason: mergeRes.parkReason,
        parkedAt: Date.now(),
      };
      this.#indexDb.setWorktree(conversationId, next);
      if (current.parkReason !== mergeRes.parkReason) {
        this.#factoryEngine.emitExternalEvent({
          topic: "factory.worktree.parked",
          source: "server",
          ...(jobId ? { jobId } : {}),
          conversationId,
          cwd: current.gitRoot,
          payload: {
            conversationId,
            ...(jobId ? { jobId } : {}),
            parkReason: mergeRes.parkReason,
            branch: mergeRes.branch,
            targetBranch: mergeRes.targetBranch,
            worktreePath: current.path,
            ...(mergeRes.conflicts && mergeRes.conflicts.length > 0 ? { conflicts: mergeRes.conflicts } : {}),
            ...(mergeRes.postMergeVerify ? { postMergeVerify: mergeRes.postMergeVerify } : {}),
          },
        });
      }
      return next;
    }
    if (mergeRes.merged) {
      const { parkReason: _parkReason, parkedAt: _parkedAt, ...cleared } = current;
      this.#indexDb.setWorktree(conversationId, cleared);
      this.#factoryEngine.emitExternalEvent({
        topic: "factory.worktree.merged",
        source: "server",
        ...(jobId ? { jobId } : {}),
        conversationId,
        cwd: current.gitRoot,
        payload: {
          conversationId,
          ...(jobId ? { jobId } : {}),
          branch: mergeRes.branch,
          targetBranch: mergeRes.targetBranch,
          strategy: mergeRes.strategy,
          cleanedUp: false,
          ...(mergeRes.commitSha ? { commitSha: mergeRes.commitSha } : {}),
          ...(mergeRes.targetHead ? { targetHead: mergeRes.targetHead } : {}),
        },
      });
      return cleared;
    }
    return current;
  }

  listParkedWorktrees(params: DaemonListParkedWorktreesParams = {}): DaemonParkedWorktreeSummary[] {
    const includeUnparked = params.includeUnparked === true;
    const entries: DaemonParkedWorktreeSummary[] = [];
    for (const item of this.#indexDb.listWithWorktrees()) {
      const worktree = item.worktree;
      if (!worktree) continue;
      const existsOnDisk = fs.existsSync(worktree.path);
      const isExplicitlyParked = worktree.parkReason !== undefined;
      if (
        !includeUnparked &&
        !isExplicitlyParked &&
        !(isTerminalConversationStatus(item.status) && existsOnDisk)
      ) {
        continue;
      }
      entries.push({
        conversationId: item.id,
        ...(item.id.startsWith("job:") ? { jobId: item.id.slice(4) } : {}),
        name: item.name,
        kind: item.kind,
        status: item.status,
        cwd: item.cwd,
        worktree,
        existsOnDisk,
        updatedAt: item.updatedAt,
      });
    }
    entries.sort((a, b) => {
      const aParked = a.worktree.parkReason !== undefined;
      const bParked = b.worktree.parkReason !== undefined;
      if (aParked !== bParked) return aParked ? -1 : 1;
      if (aParked && bParked) {
        return (b.worktree.parkedAt ?? b.updatedAt) - (a.worktree.parkedAt ?? a.updatedAt);
      }
      return b.updatedAt - a.updatedAt;
    });
    return entries;
  }

  #countParkedWorktrees(): number {
    return this.listParkedWorktrees().filter((item) => item.existsOnDisk).length;
  }

  async #measureTotalRssBytes(): Promise<number> {
    let total = process.memoryUsage().rss;
    const remoteShards = [...this.#shards.values()].filter((s) => !s.inProcess);
    if (remoteShards.length === 0) return total;
    const results = await Promise.all(
      remoteShards.map((shard) => shard.status().catch(() => undefined)),
    );
    for (const snap of results) {
      if (snap && typeof snap.rssBytes === "number" && Number.isFinite(snap.rssBytes)) {
        total += snap.rssBytes;
      }
    }
    return total;
  }

  runGc(params: DaemonGcParams = {}): Promise<DaemonGcResult> {
    const run = this.#runGcInner(params);
    this.#activeGcRuns.add(run);
    const untrack = (): void => {
      this.#activeGcRuns.delete(run);
    };
    run.then(untrack, untrack);
    return run;
  }

  async #runGcInner(params: DaemonGcParams): Promise<DaemonGcResult> {
    if (this.#closing) {
      return {
        dryRun: params.dryRun === true,
        prunedConversations: 0,
        prunedSessions: 0,
        prunedFactoryJobs: 0,
        prunedLegacyDirs: [],
        prunedParkedWorktrees: 0,
        prunedClosedBreakers: 0,
        prunedStaleMergeTrials: 0,
        walCheckpointed: false,
        logRotated: false,
        freedBytes: 0,
      };
    }
    const dryRun = params.dryRun === true;
    const olderThanDays = typeof params.olderThanDays === "number" && Number.isFinite(params.olderThanDays)
      ? Math.max(0, params.olderThanDays)
      : 30;
    const maxAgeMs = olderThanDays * 24 * 60 * 60 * 1000;
    const prunedLegacyDirs: string[] = [];
    const dryRunClearedWorktreeIds = new Set<string>();
    let prunedParkedWorktrees = 0;
    let freedBytes = 0;

    if (params.pruneParkedWorktrees === true) {
      for (const summary of this.#indexDb.listWorktreesForGc({ maxAgeMs })) {
        if (this.#closing) break;
        if (!summary.worktree) continue;
        if (fs.existsSync(summary.worktree.path)) {
          const wtBytes = measurePathBytes(summary.worktree.path);
          if (dryRun) {
            prunedParkedWorktrees += 1;
            freedBytes += wtBytes;
            dryRunClearedWorktreeIds.add(summary.id);
          } else {
            this.#worktrees.rehydrateLease(summary.id, summary.worktree);
            const cleaned = await this.#worktrees.cleanup(summary.id, true).catch(() => false);
            if (this.#closing) break;
            if (cleaned) {
              this.#indexDb.setWorktree(summary.id, null, { preserveUpdatedAt: true });
              prunedParkedWorktrees += 1;
              freedBytes += wtBytes;
            }
          }
        } else if (dryRun) {
          dryRunClearedWorktreeIds.add(summary.id);
        } else {
          this.#indexDb.setWorktree(summary.id, null, { preserveUpdatedAt: true });
        }
      }
    }

    const pruneTerminalSessions = params.pruneTerminalSessions === true;
    const convPrune = dryRun
      ? this.#indexDb.countPrunableTerminalDetailed({
          maxAgeMs,
          clearedWorktreeIds: dryRunClearedWorktreeIds,
          includeSessions: pruneTerminalSessions,
        })
      : this.#indexDb.pruneTerminalDetailed({
          maxAgeMs,
          includeSessions: pruneTerminalSessions,
        });
    const prunedConversations = convPrune.total;
    const prunedSessions = convPrune.prunedSessions;
    const prunedFactoryJobs = this.#factoryStore.pruneTerminalJobs(maxAgeMs, dryRun);
    this.#factoryStore.pruneTerminalHealStates(maxAgeMs, dryRun);

    if (params.pruneLegacyDirs && path.basename(this.paths.stateDir) === DAEMON_STATE_SCHEMA_VERSION) {
      const parentDir = path.dirname(this.paths.stateDir);
      try {
        for (const entry of fs.readdirSync(parentDir)) {
          if (entry === DAEMON_STATE_SCHEMA_VERSION) continue;
          const full = path.join(parentDir, entry);
          freedBytes += measurePathBytes(full);
          prunedLegacyDirs.push(full);
          if (!dryRun) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        }
      } catch {
        // Ignore unreadable parent directory.
      }
    }

    const prunedClosedBreakers =
      params.pruneClosedBreakers === true
        ? this.#factoryStore.pruneStaleClosedBreakers({ olderThanMs: maxAgeMs, dryRun })
        : 0;

    const prunedStaleMergeTrials =
      !dryRun && !this.#closing
        ? await this.#pruneStaleMergeTrials().catch(() => 0)
        : 0;

    let walCheckpointed = false;
    if (!dryRun && !this.#closing && params.checkpointWal === true) {
      const indexOk = this.#indexDb.checkpointWal();
      const factoryOk = this.#factoryStore.checkpointWal();
      walCheckpointed = indexOk && factoryOk;
    }

    let logRotated = false;
    if (params.rotateLog === true && this.#autoGcLogMaxBytes > 0) {
      const beforeLogBytes = statSizeOrZero(this.paths.logPath);
      const beforeBackupBytes = statSizeOrZero(`${this.paths.logPath}.1`);
      if (dryRun) {
        if (beforeLogBytes >= this.#autoGcLogMaxBytes) {
          logRotated = true;
          freedBytes += beforeBackupBytes;
        }
      } else if (rotateLogFileIfNeeded(this.paths.logPath, this.#autoGcLogMaxBytes, { inPlace: true })) {
        logRotated = true;
        const afterLogBytes = statSizeOrZero(this.paths.logPath);
        const afterBackupBytes = statSizeOrZero(`${this.paths.logPath}.1`);
        freedBytes += Math.max(0, (beforeLogBytes + beforeBackupBytes) - (afterLogBytes + afterBackupBytes));
      }
    }

    if (!dryRun && !this.#closing) {
      this.#factoryEngine.emitExternalEvent({
        topic: "factory.gc.completed",
        source: "server",
        payload: {
          prunedConversations,
          prunedSessions,
          prunedFactoryJobs,
          prunedLegacyDirs: prunedLegacyDirs.length,
          prunedParkedWorktrees,
          prunedClosedBreakers,
          prunedStaleMergeTrials,
          walCheckpointed,
          logRotated,
          freedBytes,
        },
      });
    }

    return {
      dryRun,
      prunedConversations,
      prunedSessions,
      prunedFactoryJobs,
      prunedLegacyDirs,
      prunedParkedWorktrees,
      prunedClosedBreakers,
      prunedStaleMergeTrials,
      walCheckpointed,
      logRotated,
      freedBytes,
    };
  }

  #send(client: ClientConnection, msg: DaemonWireMessage): void {
    if (client.socket.destroyed) return;
    try {
      client.socket.write(encodeWireMessage(msg));
    } catch {
      // Socket closed mid-write.
    }
  }

  #broadcastConversationEvent(conversationId: string, event: DaemonRpcEvent["event"]): void {
    for (const client of this.#clients) {
      if (!client.authenticated) continue;
      for (const [subscriptionId, sub] of client.subscriptions) {
        if (sub.conversationId === conversationId) {
          this.#send(client, { type: "event", subscriptionId, event });
        }
      }
    }
  }

  #recordSettlement(settled: SettlementResult): void {
    this.#lastSettlement.delete(settled.conversationId);
    this.#lastSettlement.set(settled.conversationId, settled);
    const MAX_CACHED_SETTLEMENTS = 512;
    while (this.#lastSettlement.size > MAX_CACHED_SETTLEMENTS) {
      const oldest = this.#lastSettlement.keys().next().value;
      if (oldest === undefined) break;
      this.#lastSettlement.delete(oldest);
    }
    this.#settlementsSincePrune += 1;
    if (this.#settlementsSincePrune >= 256) {
      this.#pruneIndex();
    }
  }

  #pruneIndex(): void {
    this.#settlementsSincePrune = 0;
    this.#lastPruneAt = Date.now();
    if (this.#closing) return;
    try {
      this.#indexDb.pruneTerminal({ maxTerminalRows: 10_000 });
    } catch {
    }
  }

  #handleShardExit(shardId: number, handle: ShardHandle, reason: string): void {
    if (this.#shards.get(shardId) !== handle) return;
    this.#shards.delete(shardId);
    if (shardId === 0) this.#cachedDiscoveredSkillPaths = undefined;
    if (this.#closing) return;

    const failedIds = this.#indexDb.failActiveOnShard(shardId, reason);
    const affected = new Set<string>(failedIds);
    for (const convId of this.#waiters.keys()) {
      if (!affected.has(convId) && this.#indexDb.get(convId)?.shardId === shardId) {
        affected.add(convId);
      }
    }
    for (const convId of this.#turnWaiters.keys()) {
      if (!affected.has(convId) && this.#indexDb.get(convId)?.shardId === shardId) {
        affected.add(convId);
      }
    }
    for (let i = 0; i < failedIds.length; i++) {
      this.#stepIdle({ type: "RunEnd" });
    }
    for (const convId of affected) {
      this.#pipelineAborts.get(convId)?.abort();
      this.#pipelineActive.delete(convId);
      this.#pipelineAborts.delete(convId);
      const settled: SettlementResult = {
        conversationId: convId,
        submissionId: 0,
        status: "unanswered",
        reason: "shard_exited",
        error: reason,
      };
      this.#wakeAllTurnWaiters(convId, settled);
      this.#recordSettlement(settled);
      const waiters = this.#waiters.get(convId);
      if (waiters) {
        this.#waiters.delete(convId);
        for (const resolve of waiters) resolve(settled);
      }
      this.#broadcastConversationEvent(convId, {
        kind: "submission_settled",
        ...settled,
      });
    }
    for (const [convId, controllers] of [...this.#questionAborts]) {
      if (affected.has(convId) || this.#indexDb.get(convId)?.shardId === shardId) {
        for (const controller of controllers) controller.abort();
      }
    }
    for (const [key, approval] of [...this.#pendingApprovals]) {
      if (affected.has(approval.conversationId) || this.#indexDb.get(approval.conversationId)?.shardId === shardId) {
        this.#pendingApprovals.delete(key);
      }
    }
    for (const [requestId, entry] of [...this.#pendingUiPrompts]) {
      if (!affected.has(entry.conversationId) && this.#indexDb.get(entry.conversationId)?.shardId !== shardId) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.#pendingUiPrompts.delete(requestId);
      for (const client of this.#clients) {
        if (client.id === entry.ownerClientId) {
          this.#send(client, {
            type: "event",
            subscriptionId: entry.ownerSubscriptionId,
            event: { kind: "ui_prompt_cancelled", conversationId: entry.conversationId, requestId },
          });
        }
      }
      entry.resolve({ cancelled: true });
    }
  }

  #getOrCreateUiState(conversationId: string): DaemonUiStateSnapshot {
    let state = this.#uiStateByConversation.get(conversationId);
    if (state) {
      this.#uiStateByConversation.delete(conversationId);
      this.#uiStateByConversation.set(conversationId, state);
      return state;
    }
    state = {
      statuses: {},
      widgets: {},
      workingVisible: true,
      toolsExpanded: false,
    };
    this.#uiStateByConversation.set(conversationId, state);
    const MAX_CACHED_UI_STATES = 512;
    while (this.#uiStateByConversation.size > MAX_CACHED_UI_STATES) {
      const oldest = this.#uiStateByConversation.keys().next().value;
      if (oldest === undefined) break;
      this.#uiStateByConversation.delete(oldest);
    }
    return state;
  }

  #recordUiEffect(conversationId: string, effect: DaemonUiEffect): void {
    const state = this.#getOrCreateUiState(conversationId);
    switch (effect.op) {
      case "set_status":
        if (effect.text === undefined) delete state.statuses[effect.key];
        else state.statuses[effect.key] = effect.text;
        break;
      case "set_widget":
        if (effect.lines === undefined) delete state.widgets[effect.key];
        else state.widgets[effect.key] = { lines: effect.lines, placement: effect.placement ?? "aboveEditor" };
        break;
      case "set_working_message":
        if (effect.message === undefined) delete state.workingMessage;
        else state.workingMessage = effect.message;
        break;
      case "set_working_visible":
        state.workingVisible = effect.visible;
        break;
      case "set_hidden_thinking_label":
        if (effect.label === undefined) delete state.hiddenThinkingLabel;
        else state.hiddenThinkingLabel = effect.label;
        break;
      case "set_title":
        state.title = effect.title;
        break;
      case "set_editor_text":
        state.editorText = effect.text;
        break;
      case "paste_to_editor":
        state.editorText = `${state.editorText ?? ""}${effect.text}`;
        break;
      case "set_tools_expanded":
        state.toolsExpanded = effect.expanded;
        break;
      case "notify":
        break;
    }
  }

  #findInteractiveWatcher(conversationId: string): { client: ClientConnection; subscriptionId: string } | undefined {
    let matched: { client: ClientConnection; subscriptionId: string } | undefined;
    for (const client of this.#clients) {
      if (!client.authenticated || client.socket.destroyed) continue;
      for (const [subscriptionId, sub] of client.subscriptions) {
        if (sub.conversationId === conversationId && sub.interactiveUi) {
          matched = { client, subscriptionId };
        }
      }
    }
    return matched;
  }

  async #syncInteractiveUiForConversation(conversationId: string, shardIdHint?: number): Promise<void> {
    const hasInteractive = Boolean(this.#findInteractiveWatcher(conversationId));
    const shardId = shardIdHint ?? this.#indexDb.resolve(conversationId)?.shardId;
    if (shardId === undefined) return;
    const shard = this.#shards.get(shardId);
    if (!shard) return;
    await shard.setInteractiveUi(conversationId, hasInteractive).catch(() => undefined);
  }

  #requestUiPrompt(
    conversationId: string,
    prompt: Omit<DaemonUiPromptRequest, "requestId" | "conversationId" | "requestedAt">,
    requestId = `uip-${randomUUID()}`,
  ): Promise<DaemonUiPromptResult> {
    const watcher = this.#findInteractiveWatcher(conversationId);
    const step = stepDaemonUiPrompt("None", {
      type: "Request",
      hasInteractiveClient: Boolean(watcher),
    });
    if (step.action !== "Dispatch" || !watcher) {
      return Promise.resolve({ cancelled: true });
    }
    const fullPrompt: DaemonUiPromptRequest = {
      requestId,
      conversationId,
      ...prompt,
      requestedAt: Date.now(),
    };
    return new Promise<DaemonUiPromptResult>((resolve) => {
      const entry: PendingUiPromptEntry = {
        phase: step.phase,
        ownerClientId: watcher.client.id,
        ownerSubscriptionId: watcher.subscriptionId,
        conversationId,
        prompt: fullPrompt,
        resolve,
      };
      if (typeof prompt.timeoutMs === "number" && prompt.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const timeoutStep = stepDaemonUiPrompt(entry.phase, { type: "Timeout" });
          entry.phase = timeoutStep.phase;
          if (timeoutStep.action === "Abort") {
            this.#pendingUiPrompts.delete(requestId);
            this.#send(watcher.client, {
              type: "event",
              subscriptionId: watcher.subscriptionId,
              event: { kind: "ui_prompt_cancelled", conversationId, requestId },
            });
            entry.resolve({ cancelled: true });
          }
        }, prompt.timeoutMs);
        entry.timer.unref();
      }
      this.#pendingUiPrompts.set(requestId, entry);
      this.#send(watcher.client, {
        type: "event",
        subscriptionId: watcher.subscriptionId,
        event: { kind: "ui_prompt_request", prompt: fullPrompt },
      });
    });
  }

  #answerUiPrompt(clientId: string, params: DaemonAnswerUiPromptParams): boolean {
    const entry = this.#pendingUiPrompts.get(params.requestId);
    if (!entry) return false;
    const isCancel = params.cancelled === true;
    const clientMatches = entry.ownerClientId === clientId;
    const step = stepDaemonUiPrompt(
      entry.phase,
      isCancel ? { type: "Cancel", clientMatches } : { type: "Answer", clientMatches },
    );
    entry.phase = step.phase;
    if (step.action === "Noop") return false;
    if (entry.timer) clearTimeout(entry.timer);
    this.#pendingUiPrompts.delete(params.requestId);
    if (step.action === "Complete") {
      entry.resolve({
        cancelled: false,
        ...(params.value !== undefined ? { value: params.value } : {}),
        ...(params.confirmed !== undefined ? { confirmed: params.confirmed } : {}),
      });
    } else {
      entry.resolve({ cancelled: true });
    }
    return true;
  }

  #abortUiPromptsForClient(clientId: string, subscriptionId?: string): void {
    for (const [requestId, entry] of [...this.#pendingUiPrompts]) {
      if (subscriptionId && entry.ownerSubscriptionId !== subscriptionId) continue;
      const step = stepDaemonUiPrompt(entry.phase, {
        type: "ClientDisconnect",
        clientMatches: entry.ownerClientId === clientId,
      });
      entry.phase = step.phase;
      if (step.action === "Abort") {
        if (entry.timer) clearTimeout(entry.timer);
        this.#pendingUiPrompts.delete(requestId);
        entry.resolve({ cancelled: true });
      }
    }
  }

  #stepIdle(event: Parameters<typeof stepDaemonIdle>[2]): boolean {
    const outcome = stepDaemonIdle(this.idleExitMs, this.#idleState, event);
    this.#idleState = outcome.next;
    return outcome.shouldClose;
  }

  #handleConnection(socket: net.Socket): void {
    const client: ClientConnection = {
      id: randomUUID().slice(0, 12),
      socket,
      authenticated: false,
      subscriptions: new Map(),
    };
    this.#clients.add(client);
    this.#stepIdle({ type: "ClientConnect" });

    const decoder = new NdjsonDecoder();
    socket.on("data", (chunk: Buffer) => {
      let messages: DaemonWireMessage[];
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        socket.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      for (const msg of messages) {
        if (msg.type === "req") {
          void this.#handleRequest(client, msg);
        }
      }
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.#clients.delete(client);
      this.#stepIdle({ type: "ClientDisconnect" });
      this.#abortUiPromptsForClient(client.id);
      for (const [subId, watcher] of [...this.#factoryWatchers]) {
        if (watcher.client === client) {
          this.#factoryWatchers.delete(subId);
        }
      }
      const affected = [...client.subscriptions.entries()];
      client.subscriptions.clear();
      for (const [subId, sub] of affected) {
        const shard = this.#shards.get(sub.shardId);
        void shard?.unwatch(subId).catch(() => undefined);
        if (sub.interactiveUi) {
          void this.#syncInteractiveUiForConversation(sub.conversationId, sub.shardId);
        }
      }
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  async #handleRequest(client: ClientConnection, req: DaemonRpcRequest): Promise<void> {
    const replyOk = (result: unknown) =>
      this.#send(client, { type: "res", id: req.id, ok: true, result });
    const replyErr = (error: unknown, code?: string) =>
      this.#send(client, {
        type: "res",
        id: req.id,
        ok: false,
        error: { message: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) },
      });

    try {
      const isHello = req.method === "hello";
      const helloParams = isHello ? ((req.params ?? {}) as { token?: string; protocolVersion?: number }) : undefined;
      const protocolMatches =
        !isHello ||
        helloParams?.protocolVersion === undefined ||
        helloParams.protocolVersion === DAEMON_PROTOCOL_VERSION;
      const tokenMatches = isHello
        ? typeof helloParams?.token === "string" &&
          Buffer.byteLength(helloParams.token) === Buffer.byteLength(this.token) &&
          timingSafeEqual(Buffer.from(helloParams.token), Buffer.from(this.token))
        : client.authenticated;

      const gate = decideDaemonAuth({
        authenticated: client.authenticated,
        isHello,
        protocolMatches,
        tokenMatches,
        closing: this.#closing,
      });
      client.authenticated = gate.nextAuthenticated;

      if (!gate.allowed) {
        if (this.#closing) {
          replyErr(new Error("Fabric daemon is shutting down"), "SHUTTING_DOWN");
        } else if (isHello && !tokenMatches) {
          replyErr(new Error("Invalid daemon authentication token"), "UNAUTHORIZED");
        } else if (isHello && !protocolMatches) {
          replyErr(
            new Error(`Daemon protocol mismatch: client=${helloParams?.protocolVersion}, daemon=${DAEMON_PROTOCOL_VERSION}`),
            "PROTOCOL_MISMATCH",
          );
        } else {
          replyErr(new Error("Daemon connection must authenticate with hello first"), "UNAUTHORIZED");
        }
        if (gate.closeConnection) client.socket.end();
        return;
      }

      if (isHello) {
        replyOk({
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          buildHash: this.paths.buildHash,
          pid: process.pid,
          clientId: client.id,
        });
        return;
      }

      const params = (req.params ?? {}) as Record<string, unknown>;
      switch (req.method) {
        case "ping":
          replyOk({ ok: true, pid: process.pid, now: Date.now() });
          return;
        case "status":
          replyOk(await this.status());
          return;
        case "shutdown":
          replyOk({ ok: true });
          setImmediate(() => void this.close());
          return;
        case "daemon.reload":
          replyOk(this.requestReload());
          return;
        case "models.list": {
          const shard0 = await this.#ensureShard(0);
          replyOk({
            models: await shard0.listModels(params.refresh === true),
            defaultModel: await shard0.defaultModelRef(),
          });
          return;
        }
        case "conversation.create":
          replyOk(
            await this.createConversation(
              stripUntrustedConversationFields(params) as unknown as DaemonCreateConversationParams,
            ),
          );
          return;
        case "conversation.get": {
          const id = String(params.conversationId ?? "");
          const { shard, summary } = await this.#shardForConversation(id);
          const current = await shard.getConversation(summary.id);
          replyOk(summary.worktree ? { ...current, worktree: summary.worktree } : current);
          return;
        }
        case "conversation.latest": {
          const cwd = path.resolve(String(params.cwd ?? process.cwd()));
          const kind = (params.kind as DaemonConversationSummary["kind"] | undefined) ?? "session";
          replyOk(this.#indexDb.latestForCwd(cwd, kind) ?? null);
          return;
        }
        case "conversation.list":
          replyOk({ conversations: this.#indexDb.list(params as DaemonListConversationsParams) });
          return;
        case "conversation.submit":
          replyOk(await this.submit(params as unknown as DaemonSubmitParams));
          return;
        case "conversation.continue": {
          const { shard, summary } = await this.#shardForConversation(String(params.conversationId ?? ""));
          const previousStatus = summary.status;
          this.#lastSettlement.delete(summary.id);
          this.#indexDb.patch(summary.id, { status: "running", updatedAt: Date.now() });
          this.#stepIdle({ type: "RunStart" });
          try {
            replyOk(await shard.continueConversation(summary.id));
          } catch (error) {
            this.#indexDb.patch(summary.id, { status: previousStatus, updatedAt: Date.now() });
            this.#stepIdle({ type: "RunEnd" });
            throw error;
          }
          return;
        }
        case "conversation.wait": {
          const id = String(params.conversationId ?? "");
          const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
          replyOk(await this.waitForSettlement(id, timeoutMs));
          return;
        }
        case "conversation.abort":
          await this.abort(String(params.conversationId ?? ""));
          replyOk({ ok: true });
          return;
        case "conversation.configure": {
          const p = stripUntrustedConversationFields(params) as unknown as DaemonConfigureParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          const updated = await shard.configure({ ...p, conversationId: summary.id });
          this.#indexDb.upsert(updated);
          replyOk(updated);
          return;
        }
        case "conversation.delete": {
          replyOk(await this.deleteConversation(String(params.conversationId ?? "")));
          return;
        }
        case "conversation.diff": {
          const p = params as unknown as DaemonConversationDiffParams;
          replyOk(
            await this.diffConversation(String(p.conversationId ?? ""), {
              ...(typeof p.maxChars === "number" ? { maxChars: p.maxChars } : {}),
              ...(Array.isArray(p.files) ? { files: p.files } : {}),
            }),
          );
          return;
        }
        case "conversation.merge": {
          const p = params as unknown as DaemonConversationMergeParams;
          replyOk(
            await this.mergeConversation(
              String(p.conversationId ?? ""),
              extractRpcMergeOptions(params),
            ),
          );
          return;
        }
        case "conversation.cleanupWorktree": {
          const p = params as unknown as DaemonConversationCleanupWorktreeParams;
          replyOk(await this.cleanupConversationWorktree(String(p.conversationId ?? ""), p.deleteBranch === true));
          return;
        }
        case "conversation.compact": {
          const { shard, summary } = await this.#shardForConversation(String(params.conversationId ?? ""));
          replyOk(await shard.compact(summary.id, typeof params.instructions === "string" ? params.instructions : undefined));
          return;
        }
        case "conversation.fork": {
          const { shard, summary } = await this.#shardForConversation(String(params.conversationId ?? ""));
          const forked = await shard.fork(
            summary.id,
            Number(params.entryId),
            typeof params.newId === "string" ? params.newId : undefined,
            typeof params.name === "string" ? params.name : undefined,
          );
          this.#indexDb.upsert(forked);
          replyOk(forked);
          return;
        }
        case "conversation.entries": {
          const p = params as unknown as DaemonEntriesParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.entries({ ...p, conversationId: summary.id }));
          return;
        }
        case "conversation.watch": {
          const p = params as unknown as DaemonWatchParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          const subscriptionId =
            typeof p.subscriptionId === "string" && p.subscriptionId.trim()
              ? p.subscriptionId.trim()
              : randomUUID().slice(0, 16);
          const interactiveUi = p.interactiveUi === true;
          client.subscriptions.set(subscriptionId, {
            shardId: shard.shardId,
            conversationId: summary.id,
            interactiveUi,
          });
          if (interactiveUi) {
            await this.#syncInteractiveUiForConversation(summary.id, shard.shardId);
          }
          // Reply with subscriptionId first, then stream snapshot + deltas.
          replyOk({ subscriptionId, conversationId: summary.id });
          await shard.watch(subscriptionId, { ...p, conversationId: summary.id }, {
            onSnapshot: (view) =>
              this.#send(client, {
                type: "event",
                subscriptionId,
                event: { kind: "watch_snapshot", conversationId: summary.id, view },
              }),
            onDelta: (ops, retired) =>
              this.#send(client, {
                type: "event",
                subscriptionId,
                event: { kind: "watch_delta", conversationId: summary.id, ops, ...(retired ? { retired } : {}) },
              }),
            onEnd: (reason, error) => {
              const removed = client.subscriptions.get(subscriptionId);
              client.subscriptions.delete(subscriptionId);
              if (removed?.interactiveUi) {
                this.#abortUiPromptsForClient(client.id, subscriptionId);
                void this.#syncInteractiveUiForConversation(summary.id, shard.shardId);
              }
              this.#send(client, {
                type: "event",
                subscriptionId,
                event: { kind: "watch_end", conversationId: summary.id, reason, ...(error ? { error } : {}) },
              });
            },
          });
          // Deliver cached UI state snapshot (statuses, widgets, title) on attach/reattach.
          const uiState = this.#uiStateByConversation.get(summary.id);
          if (uiState) {
            this.#uiStateByConversation.delete(summary.id);
            this.#uiStateByConversation.set(summary.id, uiState);
            this.#send(client, {
              type: "event",
              subscriptionId,
              event: { kind: "ui_state", conversationId: summary.id, state: uiState },
            });
          }
          // Re-deliver any pending approval waiting on this conversation.
          for (const approval of this.#pendingApprovals.values()) {
            if (approval.conversationId === summary.id) {
              this.#send(client, {
                type: "event",
                subscriptionId,
                event: { kind: "approval_request", approval },
              });
            }
          }
          return;
        }
        case "conversation.unwatch": {
          const subscriptionId = String(params.subscriptionId ?? "");
          const sub = client.subscriptions.get(subscriptionId);
          if (sub) {
            client.subscriptions.delete(subscriptionId);
            if (sub.interactiveUi) {
              this.#abortUiPromptsForClient(client.id, subscriptionId);
              await this.#syncInteractiveUiForConversation(sub.conversationId, sub.shardId);
            }
            await this.#shards.get(sub.shardId)?.unwatch(subscriptionId);
          }
          replyOk({ ok: true });
          return;
        }
        case "conversation.answerApproval": {
          const p = params as unknown as DaemonAnswerApprovalParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          this.#pendingApprovals.delete(`${summary.id}:${p.taskId}:${p.key}`);
          const hasMoreApprovals = [...this.#pendingApprovals.values()].some((a) => a.conversationId === summary.id);
          if (!hasMoreApprovals && this.#indexDb.get(summary.id)?.status === "waiting") {
            this.#indexDb.patch(summary.id, { status: "running", updatedAt: Date.now() });
          }
          const result = await shard.answerApproval({ ...p, conversationId: summary.id });
          replyOk({ result });
          return;
        }
        case "bash.exec": {
          const p = params as unknown as DaemonBashExecParams;
          if (p.conversationId) {
            const { shard, summary } = await this.#shardForConversation(p.conversationId);
            replyOk(await shard.execBash({ ...p, conversationId: summary.id }));
            return;
          }
          const shard0 = await this.#ensureShard(0);
          replyOk(await shard0.execBash(p));
          return;
        }
        case "commands.list": {
          const shard0 = await this.#ensureShard(0);
          replyOk({ commands: await shard0.listCommands() });
          return;
        }
        case "conversation.command": {
          const p = params as unknown as DaemonRunCommandParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.runCommand(summary.id, p.name, p.args ?? ""));
          return;
        }
        case "shortcuts.list": {
          const shard0 = await this.#ensureShard(0);
          replyOk({ shortcuts: await shard0.listShortcuts() });
          return;
        }
        case "conversation.shortcut": {
          const p = params as unknown as DaemonRunShortcutParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.runShortcut(summary.id, p.shortcut));
          return;
        }
        case "resources.list": {
          const shard0 = await this.#ensureShard(0);
          replyOk(await shard0.listResources());
          return;
        }
        case "markdown.capabilities": {
          const shard0 = await this.#ensureShard(0);
          replyOk({ hasTransformers: await shard0.hasMarkdownTransformers() });
          return;
        }
        case "conversation.transformMarkdown": {
          const p = params as unknown as DaemonTransformMarkdownParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk({ markdown: await shard.transformMarkdown({ ...p, conversationId: summary.id }) });
          return;
        }
        case "conversation.beforeSwitch": {
          const p = params as unknown as DaemonBeforeSwitchParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.beforeSwitch({ ...p, conversationId: summary.id }));
          return;
        }
        case "conversation.answerUiPrompt": {
          const p = params as unknown as DaemonAnswerUiPromptParams;
          replyOk({ accepted: this.#answerUiPrompt(client.id, p) });
          return;
        }
        case "conversation.syncUiState": {
          const p = params as unknown as DaemonSyncUiClientStateParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          await shard.syncUiClientState({ ...p, conversationId: summary.id });
          replyOk({ ok: true });
          return;
        }
        case "factory.events.watch": {
          const p = params as DaemonFactoryEventWatchParams & { subscriptionId?: string };
          const subscriptionId =
            typeof p.subscriptionId === "string" && p.subscriptionId.trim()
              ? p.subscriptionId.trim()
              : randomUUID().slice(0, 16);
          const topics = Array.isArray(p.topics)
            ? p.topics.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
            : undefined;
          const afterSeq =
            typeof p.afterSeq === "number" && Number.isFinite(p.afterSeq) && p.afterSeq >= 0
              ? Math.trunc(p.afterSeq)
              : undefined;
          const watcher: FactoryEventWatcher = {
            client,
            ...(topics && topics.length > 0 ? { topics } : {}),
            lastSentSeq: afterSeq ?? 0,
          };
          replyOk({ subscriptionId });
          if (afterSeq !== undefined) {
            let cursor = afterSeq;
            const maxBatches = Math.ceil(MAX_STORED_FACTORY_EVENTS / 1_000) + 1;
            for (let batchIdx = 0; batchIdx < maxBatches; batchIdx += 1) {
              const replay = this.#factoryEngine.listEvents({ afterSeq: cursor, limit: 1_000 });
              if (replay.length === 0) break;
              for (const event of replay) {
                if (event.seq <= watcher.lastSentSeq) continue;
                if (!matchesFactoryTopics(watcher.topics, event.topic)) continue;
                watcher.lastSentSeq = event.seq;
                this.#send(client, {
                  type: "event",
                  subscriptionId,
                  event: { kind: "factory_event", event },
                });
              }
              const lastSeq = replay[replay.length - 1]!.seq;
              if (replay.length < 1_000 || lastSeq <= cursor) break;
              cursor = lastSeq;
            }
          }
          this.#factoryWatchers.set(subscriptionId, watcher);
          return;
        }
        case "factory.events.unwatch": {
          const subscriptionId = String(params.subscriptionId ?? "");
          const watcher = this.#factoryWatchers.get(subscriptionId);
          if (watcher && watcher.client === client) {
            this.#factoryWatchers.delete(subscriptionId);
          }
          replyOk({ ok: true });
          return;
        }
        default: {
          const factory = await this.#handleFactoryRequest(req.method, params);
          if (factory.handled) {
            replyOk(factory.result);
            return;
          }
          replyErr(new Error(`Unknown daemon method: ${req.method}`), "METHOD_NOT_FOUND");
        }
      }
    } catch (error) {
      replyErr(error);
    }
  }

  #recordChildActorHop(conversationId: string, ctx: { actorId: string; hopDepth: number }): void {
    this.#childActorHopByConv.delete(conversationId);
    if (this.#childActorHopByConv.size >= 512) {
      const oldestKey = this.#childActorHopByConv.keys().next().value;
      if (oldestKey !== undefined) this.#childActorHopByConv.delete(oldestKey);
    }
    this.#childActorHopByConv.set(conversationId, ctx);
  }

  #resolveActorCallerContext(opts: {
    callerConversationId?: unknown;
    callerActorId?: unknown;
    originActorId?: unknown;
    hopDepth?: unknown;
  }): { originActorId?: string; hopDepth?: number } {
    const callerConvId =
      typeof opts.callerConversationId === "string" && opts.callerConversationId.trim()
        ? opts.callerConversationId.trim()
        : undefined;
    const callerActorId =
      typeof opts.callerActorId === "string" && opts.callerActorId.trim()
        ? opts.callerActorId.trim()
        : undefined;
    const requestedOrigin =
      typeof opts.originActorId === "string" && opts.originActorId.trim()
        ? opts.originActorId.trim()
        : undefined;
    const rawHop =
      typeof opts.hopDepth === "number" && Number.isFinite(opts.hopDepth)
        ? Math.trunc(opts.hopDepth)
        : undefined;
    const childCtx = callerConvId ? this.#childActorHopByConv.get(callerConvId) : undefined;
    if (childCtx && callerConvId) {
      this.#childActorHopByConv.delete(callerConvId);
      this.#childActorHopByConv.set(callerConvId, childCtx);
    }
    const activeCtx =
      childCtx ??
      (callerConvId ? this.#activeActorTurnByConv.get(callerConvId) : undefined) ??
      (callerActorId ? this.#activeActorTurnByConv.get(`actor:${callerActorId}`) : undefined);
    const effectiveOrigin = callerActorId ?? activeCtx?.actorId ?? requestedOrigin;
    let effectiveHop = rawHop !== undefined && rawHop >= 0 ? rawHop : undefined;
    if (activeCtx !== undefined) {
      effectiveHop = Math.max(effectiveHop ?? 0, activeCtx.hopDepth);
    }
    return {
      ...(effectiveOrigin ? { originActorId: effectiveOrigin } : {}),
      ...(effectiveHop !== undefined && (effectiveHop > 0 || activeCtx !== undefined || callerActorId !== undefined)
        ? { hopDepth: effectiveHop }
        : {}),
    };
  }

  #enqueueFactoryJobWithOrigin(
    rawParams: DaemonFactoryEnqueueParams & {
      callerConversationId?: unknown;
      callerActorId?: unknown;
      originActorId?: unknown;
      hopDepth?: unknown;
    },
  ): DaemonFactoryJob {
    const {
      originActorId: topOrigin,
      hopDepth: topHop,
      callerActorId,
      callerConversationId,
      ...rawRest
    } = rawParams;
    const params = sanitizePipelineFields(
      stripInternalHealerKeys(rawRest) as unknown as Record<string, unknown>,
    ) as unknown as DaemonFactoryEnqueueParams;
    if (params.cwd) {
      const resolvedCwd = path.resolve(params.cwd);
      this.#decisionSweeper.trackRoot(resolvedCwd);
    }
    const basePayload =
      params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
        ? sanitizePipelineFields(stripInternalHealerKeys(params.payload))
        : undefined;
    const hasTopSkills = params.skills !== undefined;
    const hasPayloadSkills =
      basePayload !== undefined && Object.hasOwn(basePayload, "skills") && basePayload.skills !== undefined;
    if (hasTopSkills && hasPayloadSkills) {
      throw new Error("factory job cannot specify both skills and payload.skills");
    }
    if (hasTopSkills) {
      const cleanSkills = sanitizeFactorySkillsInput(params.skills, "skills");
      assertKnownSkillPack(cleanSkills, this.#knownSkillPackNames, "skills");
      if (cleanSkills !== undefined) {
        params.skills = cleanSkills;
      }
    }
    if (hasPayloadSkills && basePayload) {
      const cleanPayloadSkills = sanitizeFactorySkillsInput(basePayload.skills, "payload.skills");
      assertKnownSkillPack(cleanPayloadSkills, this.#knownSkillPackNames, "payload.skills");
      if (cleanPayloadSkills !== undefined) {
        basePayload.skills = cleanPayloadSkills;
      }
    }
    const { originActorId, hopDepth } = this.#resolveActorCallerContext({
      callerConversationId,
      callerActorId,
      originActorId: topOrigin ?? basePayload?.originActorId,
      hopDepth: topHop ?? basePayload?.hopDepth,
    });
    const nextPayload: Record<string, unknown> | undefined =
      basePayload || originActorId || hopDepth !== undefined
        ? {
            ...(basePayload ?? {}),
            ...(originActorId ? { originActorId } : {}),
            ...(hopDepth !== undefined && hopDepth > 0 ? { hopDepth } : {}),
          }
        : undefined;
    if (nextPayload && hopDepth === 0) delete nextPayload.hopDepth;
    const enrichedParams: DaemonFactoryEnqueueParams = nextPayload
      ? { ...params, payload: nextPayload }
      : params;
    return this.#factoryEngine.enqueueJob(enrichedParams);
  }

  async #handleFactoryRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ handled: true; result: unknown } | { handled: false }> {
    const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : undefined;
    const requireActorCwd = (): string | undefined => {
      if (params.cwd !== undefined && cwd === undefined) {
        throw new Error("factory.actors cwd must be a non-empty string");
      }
      return cwd;
    };
    const explicitId = typeof params.id === "string" && params.id.trim() ? params.id.trim() : undefined;
    const explicitName = typeof params.name === "string" && params.name.trim() ? params.name.trim() : undefined;
    const resolveActorTarget = (): DaemonFactoryActor | undefined => {
      const actorCwd = requireActorCwd();
      if (explicitId) {
        const actor = this.#factoryEngine.getActor(explicitId, actorCwd);
        if (!actor) return undefined;
        if (explicitName && actor.name !== explicitName) return undefined;
        return actor;
      }
      return explicitName ? this.#factoryStore.getActorByName(explicitName, actorCwd) : undefined;
    };
    switch (method) {
      case "factory.status":
        return { handled: true, result: this.#factoryEngine.status() };
      case "factory.jobs.enqueue":
        return {
          handled: true,
          result: this.#enqueueFactoryJobWithOrigin(
            params as unknown as DaemonFactoryEnqueueParams & { originActorId?: unknown; hopDepth?: unknown },
          ),
        };
      case "factory.jobs.get":
        return { handled: true, result: this.#factoryEngine.getJob(String(params.id ?? "")) ?? null };
      case "factory.jobs.list":
        return {
          handled: true,
          result: { jobs: this.#factoryEngine.listJobs(params as DaemonFactoryJobsFilter) },
        };
      case "factory.jobs.retry":
        return {
          handled: true,
          result: this.#factoryEngine.retryJob(
            String(params.id ?? ""),
            params.cascade === true ? { cascade: true } : undefined,
          ),
        };
      case "factory.jobs.cancel":
        return { handled: true, result: this.#factoryEngine.cancelJob(String(params.id ?? "")) };
      case "factory.jobs.diff": {
        const p = params as unknown as DaemonFactoryJobDiffParams;
        return {
          handled: true,
          result: await this.factoryDiffJob(String(p.id ?? ""), {
            ...(typeof p.maxChars === "number" ? { maxChars: p.maxChars } : {}),
            ...(Array.isArray(p.files) ? { files: p.files } : {}),
          }),
        };
      }
      case "factory.jobs.merge": {
        const p = params as unknown as DaemonFactoryJobMergeParams;
        return {
          handled: true,
          result: await this.factoryMergeJob(
            String(p.id ?? ""),
            extractRpcMergeOptions(params),
          ),
        };
      }
      case "factory.schedules.upsert":
        return {
          handled: true,
          result: this.#factoryEngine.upsertSchedule(
            sanitizeExternalScheduleParams(
              params as unknown as DaemonFactoryScheduleUpsertParams,
              this.#knownSkillPackNames,
            ),
          ),
        };
      case "factory.schedules.list":
        return { handled: true, result: { schedules: this.#factoryEngine.listSchedules() } };
      case "factory.schedules.delete":
        return {
          handled: true,
          result: { deleted: this.#factoryEngine.deleteSchedule(String(params.id ?? "")) },
        };
      case "factory.actors.upsert": {
        const sanitized = this.#sanitizeActorUpsertParams(params as unknown as DaemonFactoryActorUpsertParams);
        const actor = this.#factoryEngine.upsertActor(sanitized);
        this.#evictActorSkillsCache(actor.id);
        const meshRoot = actor.meshRoot ?? path.join(actor.cwd, ".pi", "fabric", "mesh");
        this.#decisionSweeper.trackRoot(actor.cwd, meshRoot);
        return { handled: true, result: actor };
      }
      case "factory.actors.list":
        return { handled: true, result: { actors: this.#factoryEngine.listActors(requireActorCwd()) } };
      case "factory.actors.get":
        return { handled: true, result: resolveActorTarget() ?? null };
      case "factory.actors.delete": {
        const target = resolveActorTarget();
        return {
          handled: true,
          result: { deleted: target ? await this.#factoryEngine.deleteActor(target.id) : false },
        };
      }
      case "factory.actors.setEnabled": {
        const actorKey = explicitId ?? explicitName ?? "";
        if (!actorKey) throw new Error("factory.actors.setEnabled requires id or name");
        if (typeof params.enabled !== "boolean") {
          throw new Error("factory.actors.setEnabled requires boolean enabled");
        }
        const target = resolveActorTarget();
        if (!target) throw new Error(`Unknown daemon factory actor: ${actorKey}`);
        const actor = this.#factoryEngine.setActorEnabled(target.id, params.enabled);
        if (!actor) throw new Error(`Unknown daemon factory actor: ${actorKey}`);
        return { handled: true, result: { actor } };
      }
      case "factory.actors.ask": {
        const target = resolveActorTarget();
        if (!target) throw new Error(`Unknown daemon factory actor: ${explicitId ?? explicitName ?? ""}`);
        return {
          handled: true,
          result: await this.#factoryEngine.askActor(
            target.id,
            String(params.message ?? ""),
            params.data,
            typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
          ),
        };
      }
      case "factory.actors.tell": {
        const target = resolveActorTarget();
        if (!target) throw new Error(`Unknown daemon factory actor: ${explicitId ?? explicitName ?? ""}`);
        return {
          handled: true,
          result: this.#factoryEngine.tellActor(target.id, String(params.message ?? ""), params.data),
        };
      }
      case "factory.breakers.list":
        return { handled: true, result: this.#factoryEngine.listBreakers() };
      case "factory.breakers.reset": {
        const scopeKey = typeof params.scopeKey === "string" ? params.scopeKey.trim() : "";
        if (!scopeKey) throw new Error("factory.breakers.reset requires scopeKey");
        return { handled: true, result: { reset: this.#factoryEngine.resetBreaker(scopeKey) } };
      }
      case "factory.parked.list":
        return {
          handled: true,
          result: { worktrees: this.listParkedWorktrees(params as DaemonListParkedWorktreesParams) },
        };
      case "factory.events.list":
        return {
          handled: true,
          result: { events: this.#factoryEngine.listEvents(params as DaemonFactoryEventsFilter) },
        };
      case "factory.decisions.list": {
        const p = params as DaemonFactoryDecisionListParams;
        const statusFilter =
          typeof p.status === "string" && p.status.trim() ? (p.status.trim() as DecisionStatus) : undefined;
        const limitFilter = typeof p.limit === "number" ? p.limit : undefined;
        if (p.allRepos === true) {
          if (typeof p.cwd === "string" && p.cwd.trim()) {
            this.#decisionSweeper.trackRoot(p.cwd);
          }
          const entries = await this.#decisionSweeper.listAcrossRepos({
            ...(statusFilter !== undefined ? { status: statusFilter } : {}),
            ...(limitFilter !== undefined ? { limit: limitFilter } : {}),
          });
          return {
            handled: true,
            result: { decisions: entries.map(({ record, cwd: repoCwd }) => toDecisionSummary(record, repoCwd)) },
          };
        }
        const { store, cwd: resolvedCwd } = this.#decisionSweeper.trackRoot(p.cwd);
        const records = await store.list({
          ...(statusFilter !== undefined ? { status: statusFilter } : {}),
          ...(limitFilter !== undefined ? { limit: limitFilter } : {}),
        });
        return {
          handled: true,
          result: { decisions: records.map((r) => toDecisionSummary(r, resolvedCwd)) },
        };
      }
      case "factory.decisions.answer": {
        const p = params as unknown as DaemonFactoryDecisionAnswerParams;
        const id = String(p.id ?? "");
        if (!id) throw new Error("factory.decisions.answer requires id");
        if (typeof p.answer !== "string") throw new Error("factory.decisions.answer requires answer");
        const { store, cwd: resolvedCwd } = this.#decisionSweeper.trackRoot(p.cwd);
        const existing = await store.get(id);
        if (!existing) throw new Error(`Unknown decision: ${id}`);
        const answerInput = existing.options
          ? { optionId: p.answer, ...(typeof p.note === "string" ? { text: p.note } : {}) }
          : { text: p.answer };
        const updated = await store.answer(id, answerInput, {
          answeredBy: "operator",
          via: "factory.rpc",
          answererKind: "person",
        });
        this.#factoryEngine.emitExternalEvent({
          topic: "factory.decision.answered",
          source: "server",
          cwd: resolvedCwd,
          payload: {
            id: updated.id,
            title: updated.title,
            answer: p.answer,
            ...(typeof p.note === "string" ? { note: p.note } : {}),
            status: updated.status,
            cwd: resolvedCwd,
          },
        });
        return {
          handled: true,
          result: { decision: toDecisionSummary(updated, resolvedCwd) },
        };
      }
      case "factory.decisions.cancel": {
        const p = params as unknown as DaemonFactoryDecisionCancelParams;
        const id = String(p.id ?? "");
        if (!id) throw new Error("factory.decisions.cancel requires id");
        const reason = typeof p.reason === "string" ? p.reason : undefined;
        const { store, cwd: resolvedCwd } = this.#decisionSweeper.trackRoot(p.cwd);
        const updated = await store.cancel(id, {
          answeredBy: "operator",
          via: "factory.rpc",
          answererKind: "person",
        });
        this.#factoryEngine.emitExternalEvent({
          topic: "factory.decision.cancelled",
          source: "server",
          cwd: resolvedCwd,
          payload: {
            id: updated.id,
            title: updated.title,
            ...(reason !== undefined ? { reason } : {}),
            status: updated.status,
            cwd: resolvedCwd,
          },
        });
        return {
          handled: true,
          result: { decision: toDecisionSummary(updated, resolvedCwd) },
        };
      }
      case "factory.repos.list":
        return { handled: true, result: { repos: this.#factoryStore.listRepos() } };
      case "factory.repos.watch": {
        const p = params as { repoRoot?: unknown };
        return { handled: true, result: await this.watchFactoryRepo(String(p.repoRoot ?? "")) };
      }
      case "factory.repos.unwatch": {
        const p = params as { repoRoot?: unknown };
        return { handled: true, result: await this.unwatchFactoryRepo(String(p.repoRoot ?? "")) };
      }
      case "factory.repos.sync": {
        const p = params as { repoRoot?: unknown };
        const repoRoot = typeof p.repoRoot === "string" && p.repoRoot.trim() ? p.repoRoot.trim() : undefined;
        return { handled: true, result: { results: await this.syncFactoryRepos(repoRoot) } };
      }
      case "daemon.gc":
        return { handled: true, result: await this.runGc(params as DaemonGcParams) };
      default:
        return { handled: false };
    }
  }

  async #checkIdle(): Promise<void> {
    if (this.#closing || this.idleExitMs <= 0) return;
    if (Date.now() - this.#lastPruneAt >= 60_000) this.#pruneIndex();
    const snap = await this.status().catch(() => undefined);
    const pins = this.#factoryStore.countFactoryPins();
    if (pins !== this.#idleState.factoryPins) {
      this.#stepIdle({ type: "SetFactoryPins", pins });
    }
    // Reconcile verified idle state against live shard activity counts before ticking.
    this.#idleState = {
      ...this.#idleState,
      clients: this.#clients.size,
      activeRuns: snap ? snap.activeConversations : Math.max(1, this.#idleState.activeRuns),
    };
    const shouldClose = this.#stepIdle({ type: "Tick", now: Date.now() });
    if (shouldClose) {
      await this.close();
    }
  }

  async #sendAlertNotification(payload: {
    title: string;
    body: string;
    category: string;
    urgency?: "low" | "normal" | "critical";
    glyph?: string;
    transient?: boolean;
  }): Promise<void> {
    if (!this.#desktopNotificationsEnabled || process.platform !== "linux") return;
    try {
      const { sendDesktopNotification } = await import("../linux/omarchy.js");
      sendDesktopNotification({
        appName: "pi-fabric",
        ...payload,
      });
    } catch {
      // Best-effort notification: never disrupt daemon execution.
    }
  }

  async #notifyFactoryJobSettled(job: DaemonFactoryJob): Promise<void> {
    if (job.status !== "Completed" && job.status !== "DeadLetter") return;
    if (job.status === "Completed") {
      await this.#sendAlertNotification({
        title: `Factory ${job.kind} completed`,
        body: `${job.id} (${path.basename(job.cwd) || job.cwd})`,
        category: "factory.job_completed",
        urgency: "normal",
        glyph: "󰄬",
        transient: true,
      });
    } else {
      await this.#sendAlertNotification({
        title: `Factory ${job.kind} failed`,
        body: `${job.id}: ${job.error ?? "exceeded retry budget"}`,
        category: "factory.job_failed",
        urgency: "critical",
        glyph: "󰅚",
      });
    }
  }

  close(): Promise<void> {
    if (this.#closedPromise) return this.#closedPromise;
    this.#closing = true;
    this.#unsubscribeFactoryEvents?.();
    this.#unsubscribeFactoryEvents = undefined;
    this.#factoryWatchers.clear();
    if (this.#buildWatchTimer) {
      clearInterval(this.#buildWatchTimer);
      this.#buildWatchTimer = undefined;
    }
    if (this.#reloadDrainTimer) {
      clearInterval(this.#reloadDrainTimer);
      this.#reloadDrainTimer = undefined;
    }
    this.#factoryHealer.close();
    this.#decisionSweeper.close();
    this.#projectPipelineCache.clear();
    this.#actorSkillsCache.clear();
    this.#cachedDiscoveredSkillPaths = undefined;
    this.#childActorHopByConv.clear();
    this.#stepIdle({ type: "Shutdown" });
    this.#closedPromise = (async () => {
      if (this.#idleTimer) {
        clearInterval(this.#idleTimer);
        this.#idleTimer = undefined;
      }
      this.#stopHeartbeat?.();
      this.#stopHeartbeat = undefined;

      for (const ctrl of this.#pipelineAborts.values()) {
        ctrl.abort();
      }
      this.#pipelineAborts.clear();
      this.#pipelineActive.clear();
      this.#earlyTurnSettlements.clear();
      for (const [convId, bySub] of [...this.#turnWaiters]) {
        this.#turnWaiters.delete(convId);
        for (const [subId, waiters] of bySub) {
          const shutdownSettled: SettlementResult = {
            conversationId: convId,
            submissionId: subId,
            status: "unanswered",
            reason: "shutdown",
            error: "Fabric daemon is shutting down",
          };
          for (const resolve of waiters) resolve(shutdownSettled);
        }
      }
      for (const [convId, waiters] of [...this.#waiters]) {
        this.#waiters.delete(convId);
        const shutdownSettled: SettlementResult = {
          conversationId: convId,
          submissionId: 0,
          status: "unanswered",
          reason: "shutdown",
          error: "Fabric daemon is shutting down",
        };
        for (const resolve of waiters) resolve(shutdownSettled);
      }

      for (const [requestId, entry] of [...this.#pendingUiPrompts]) {
        if (entry.timer) clearTimeout(entry.timer);
        this.#pendingUiPrompts.delete(requestId);
        entry.resolve({ cancelled: true });
      }
      for (const client of this.#clients) {
        client.socket.destroy();
      }
      this.#clients.clear();

      const ownsSocket = this.#ownsSocket || this.#server.listening;
      await new Promise<void>((resolve) => {
        if (!this.#server.listening) return resolve();
        this.#server.close(() => resolve());
      });

      await this.#factoryEngine.stop().catch(() => undefined);
      if (this.#pipelineTasks.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.allSettled([...this.#pipelineTasks]),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 2_000);
              timer.unref();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      this.#factoryStore.requeueInflightForShutdown(Date.now());
      await Promise.allSettled([...this.#activeGcRuns]);
      await Promise.allSettled([...this.#externalManagers.values()].map((manager) => manager.close()));
      this.#externalManagers.clear();
      this.#headlessDecisionStores.clear();
      this.#externalAgents.clear();
      this.#deletedExternalResults.clear();
      await Promise.allSettled([...this.#shards.values()].map((shard) => shard.close()));
      this.#shards.clear();
      this.#factoryStore.close();
      this.#indexDb.close();

      for (const ownerFile of [this.paths.ownerPath, this.paths.stateOwnerPath]) {
        try {
          const current = readJson<DaemonOwnerRecord>(ownerFile);
          if (current?.token === this.token) {
            fs.rmSync(ownerFile, { force: true });
          }
        } catch {
          // Best-effort owner cleanup.
        }
      }
      if (process.platform !== "win32" && ownsSocket) {
        try { fs.rmSync(this.paths.socketPath, { force: true }); } catch {}
      }
    })();
    return this.#closedPromise;
  }
}
