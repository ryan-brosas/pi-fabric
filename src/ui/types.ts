import type { FabricActorInfo, FabricActorMessage, GlobalActorDefinition } from "../actors/types.js";
import type { FabricActivityRun } from "../activity/types.js";
import type { FabricComponentGraph } from "../components/types.js";
import type { MeshEvent } from "../mesh/store.js";
import type { FabricMainAgentInfo } from "../main-agent.js";
import type {
  FabricParticipantCapability,
  FabricParticipantInfo,
  FabricParticipantKind,
  FabricParticipantResidency,
  FabricPeerInfo,
} from "../topology/types.js";
import type { AgentUsage } from "../agents/types.js";
import type { FabricAgentRunner } from "../config.js";

export type FabricUiMain = FabricMainAgentInfo;
export type FabricUiPeer = FabricPeerInfo;

export interface FabricUiAgent {
  id: string;
  name: string;
  status: string;
  runner?: FabricAgentRunner;
  residency?: FabricParticipantResidency;
  transport: string;
  cwd: string;
  task?: string;
  model?: string;
  thinking?: string;
  currentTool?: string;
  /** Latest declared fabric_exec display name. */
  milestone?: string;
  startedAt?: number;
  updatedAt?: number;
  finishedAt?: number;
  turns?: number;
  toolCalls?: number;
  usage?: AgentUsage;
  text?: string;
  value?: unknown;
  error?: string;
  logFile?: string;
  attachCommand?: string;
  branch?: string;
  worktree?: string;
  actorId?: string;
  actorName?: string;
  runId?: string;
  phaseId?: string;
  parentId?: string;
  nestingDepth?: number;
  rootId?: string;
  ownerHostId?: string;
  local?: boolean;
  stale?: boolean;
  participantKind?: FabricParticipantKind;
  capabilities?: FabricParticipantCapability[];
  sandboxDowngradeReason?: string;
  oracleTampered?: boolean;
  parkReason?: string;
}

export interface FabricUiActor extends FabricActorInfo {
  /** The actor's default instruction (persona text); shown and edited in the dashboard. */
  instructions: string;
  recentMessages: FabricActorMessage[];
  ownerHostId?: string;
  local?: boolean;
  worker?: FabricUiAgent;
}

export interface FabricUiStateEntry {
  key: string;
  label: string;
  status: string;
  owner?: string;
  detail?: string;
  value: unknown;
  version: number;
  updatedAt: number;
}

export interface FabricUiPendingPermission {
  id: string;
  ref: string;
  risk: string;
  preview: string;
  reason: string;
  cwd: string;
}

export interface FabricUiDaemonFactorySummary {
  openBreakers: number;
  rollingSpendUsd: number;
  parkedWorktrees: number;
  waitingDepsJobs?: number;
}

export interface FabricDashboardSnapshot {
  shells?: import("../core/shell-jobs.js").FabricShellJobInfo[];
  pendingPermissions?: FabricUiPendingPermission[];
  daemonFactory?: FabricUiDaemonFactorySummary;
  now: number;
  /** This root session's peer label, such as `FAB-3`; it heads the widget. */
  sessionLabel?: string;
  widgetDismissedAt?: number;
  runs: FabricActivityRun[];
  main: FabricUiMain;
  peers: FabricUiPeer[];
  participants?: FabricParticipantInfo[];
  agents: FabricUiAgent[];
  actors: FabricUiActor[];
  componentGraph: FabricComponentGraph;
  /** Project-independent actor templates from the global registry. */
  globalActors: GlobalActorDefinition[];
  state: FabricUiStateEntry[];
  events: MeshEvent[];
}

export const activeStatuses = new Set([
  "queued",
  "pending",
  "ready",
  "claimed",
  "running",
  "in_progress",
  "blocked",
  "loading",
  "active",
  "unloading",
]);

export const isActiveStatus = (status: string): boolean => activeStatuses.has(status);

export const orderAgentsByCreation = (agents: FabricUiAgent[]): FabricUiAgent[] =>
  agents
    .map((agent, index) => ({ agent, index }))
    .sort(
      (left, right) =>
        (left.agent.startedAt ?? Number.MAX_SAFE_INTEGER) -
          (right.agent.startedAt ?? Number.MAX_SAFE_INTEGER) ||
        left.index - right.index,
    )
    .map(({ agent }) => agent);
