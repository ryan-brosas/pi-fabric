import { createHash } from "node:crypto";
import path from "node:path";
import { ActorMeshMonitor } from "../actors/mesh-monitor.js";
import { DEFAULT_FABRIC_CONFIG } from "../config.js";
import { MeshStore, type MeshEvent } from "../mesh/store.js";
import { defaultRssLowWatermark, stepDaemonRssBackpressure } from "../verified/daemon.js";
import {
  formatFactoryEventPrompt,
  matchFactoryTopic,
  nextHopDepth,
  shouldDispatchFactoryEventToActor,
} from "./factory-events.js";
import type {
  BreakerRecoveredEvent,
  DaemonFactoryStore,
  FactoryEventInput,
  ResolvedFactoryBreakerPolicy,
} from "./factory-store.js";
import type {
  DaemonFactoryActor,
  DaemonFactoryActorUpsertParams,
  DaemonFactoryBreakerLimits,
  DaemonFactoryBreakerState,
  DaemonFactoryEnqueueParams,
  DaemonFactoryEvent,
  DaemonFactoryEventsFilter,
  DaemonFactoryJob,
  DaemonFactoryJobCheckpoint,
  DaemonFactoryJobsFilter,
  DaemonFactoryRetryResult,
  DaemonFactorySchedule,
  DaemonFactoryScheduleUpsertParams,
  DaemonFactoryStatusSnapshot,
} from "./protocol.js";

export interface DaemonFactoryEngineOptions {
  store: DaemonFactoryStore;
  stateDir: string;
  maxConcurrent?: number;
  tickMs?: number;
  now?: () => number;
  disableTimers?: boolean;
  breakerPolicy?: DaemonFactoryBreakerLimits;
  runPromptJob(job: DaemonFactoryJob): Promise<{ conversationId?: string; result: unknown; costUsd?: number }>;
  runActorTurn(actor: DaemonFactoryActor, job: DaemonFactoryJob): Promise<{ conversationId?: string; result: unknown; costUsd?: number }>;
  deleteActorConversation?(actorId: string): Promise<void>;
  onPinsChanged?(pins: number): void;
  onJobSettled?(job: DaemonFactoryJob): void;
  onBreakerTripped?(event: { scopeKey: string; reason: string; action: string; openUntil?: number }): void;
  countParkedWorktrees?(): number;
  maxRssBytes?: number;
  measureRssBytes?: () => Promise<number> | number;
  onRssBackpressureChanged?: (event: { active: boolean; rssBytes: number; limitBytes: number }) => void;
  autoGcIntervalMs?: number;
  runAutoGc?: () => Promise<void>;
  isClosing?: () => boolean;
  isClaimPaused?: () => boolean;
}

export type FactoryEventListener = (event: DaemonFactoryEvent) => void;

type JobEventKind = "completed" | "failed" | "dead_letter" | "cancelled" | "requeued";

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_TICK_MS = 500;
const MAX_BACKOFF_MS = 60_000;
const AUTO_GC_PRESSURE_COOLDOWN_MS = 60_000;

function resolveGlobalBreakerPolicy(input?: DaemonFactoryBreakerLimits): ResolvedFactoryBreakerPolicy {
  const defaults = DEFAULT_FABRIC_CONFIG.agents.factory!;
  const nonNegInt = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
  const nonNegFloat = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  const posInt = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : fallback;
  return {
    maxConsecutiveFailures: nonNegInt(input?.maxConsecutiveFailures, defaults.maxConsecutiveFailures ?? 5),
    maxWindowSpendUsd: nonNegFloat(input?.maxWindowSpendUsd, defaults.maxWindowSpendUsd ?? 25),
    spendWindowMs: posInt(input?.spendWindowMs, defaults.spendWindowMs ?? 3_600_000),
    maxTriggersPerWindow: nonNegInt(input?.maxTriggersPerWindow, defaults.maxTriggersPerWindow ?? 60),
    triggerWindowMs: posInt(input?.triggerWindowMs, defaults.triggerWindowMs ?? 3_600_000),
    cooldownMs: posInt(input?.cooldownMs, defaults.cooldownMs ?? 900_000),
  };
}

function tightenIntCap(base: number, override: number | undefined): number {
  if (typeof override !== "number" || !Number.isFinite(override) || override <= 0) return base;
  const normalized = Math.trunc(override);
  if (normalized <= 0) return base;
  return base > 0 ? Math.min(base, normalized) : normalized;
}

function tightenFloatCap(base: number, override: number | undefined): number {
  if (typeof override !== "number" || !Number.isFinite(override) || override <= 0) return base;
  return base > 0 ? Math.min(base, override) : override;
}

function tightenWindowMs(base: number, override: number | undefined): number {
  if (typeof override !== "number" || !Number.isFinite(override) || override <= 0) return base;
  const normalized = Math.trunc(override);
  return normalized > 0 ? Math.max(base, normalized) : base;
}

function mergeBreakerPolicy(
  base: ResolvedFactoryBreakerPolicy,
  override?: DaemonFactoryBreakerLimits,
): ResolvedFactoryBreakerPolicy {
  if (!override) return base;
  return {
    maxConsecutiveFailures: tightenIntCap(base.maxConsecutiveFailures, override.maxConsecutiveFailures),
    maxWindowSpendUsd: tightenFloatCap(base.maxWindowSpendUsd, override.maxWindowSpendUsd),
    spendWindowMs: tightenWindowMs(base.spendWindowMs, override.spendWindowMs),
    maxTriggersPerWindow: tightenIntCap(base.maxTriggersPerWindow, override.maxTriggersPerWindow),
    triggerWindowMs: tightenWindowMs(base.triggerWindowMs, override.triggerWindowMs),
    cooldownMs: tightenWindowMs(base.cooldownMs, override.cooldownMs),
  };
}

function extractPositiveCostUsd(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function extractOutcomeCostUsd(outcome: { result: unknown; costUsd?: number }): number | undefined {
  const direct = extractPositiveCostUsd(outcome.costUsd);
  if (direct !== undefined) return direct;
  if (outcome.result && typeof outcome.result === "object") {
    const usage = (outcome.result as { usage?: unknown }).usage;
    if (usage && typeof usage === "object") {
      return extractPositiveCostUsd((usage as { cost?: unknown }).cost);
    }
  }
  return undefined;
}

/**
 * Background daemon work engine managing persistent jobs, cron/interval/once
 * schedules, durable actor mesh triggers, and verified idle pins.
 */
export class DaemonFactoryEngine {
  readonly #store: DaemonFactoryStore;
  readonly #stateDir: string;
  readonly #maxConcurrent: number;
  readonly #tickMs: number;
  readonly #now: () => number;
  readonly #disableTimers: boolean;
  readonly #globalPolicy: ResolvedFactoryBreakerPolicy;
  readonly #options: DaemonFactoryEngineOptions;
  readonly #maxRssBytes: number;
  readonly #autoGcIntervalMs: number;
  readonly #activeJobs = new Map<string, Promise<void>>();
  readonly #activePools = new Set<string>();
  readonly #jobWaiters = new Map<string, Set<{ resolve: (job: DaemonFactoryJob) => void; reject: (err: Error) => void }>>();
  readonly #meshMonitors = new Map<string, { monitor: ActorMeshMonitor; store: MeshStore; actors: DaemonFactoryActor[] }>();
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;
  #wakeQueued = false;
  #closed = false;
  readonly #eventListeners = new Set<FactoryEventListener>();
  #lastRssBytes: number | undefined;
  #rssBackpressureActive = false;
  #lastPeriodicGcAt = Number.NEGATIVE_INFINITY;
  #lastPressureGcAt = Number.NEGATIVE_INFINITY;
  #autoGcPromise: Promise<void> | undefined;

  constructor(options: DaemonFactoryEngineOptions) {
    this.#store = options.store;
    this.#stateDir = options.stateDir;
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.#tickMs = Math.max(25, options.tickMs ?? DEFAULT_TICK_MS);
    this.#now = options.now ?? (() => Date.now());
    this.#disableTimers = Boolean(options.disableTimers);
    this.#globalPolicy = resolveGlobalBreakerPolicy(options.breakerPolicy);
    this.#options = options;
    this.#maxRssBytes =
      typeof options.maxRssBytes === "number" && Number.isFinite(options.maxRssBytes) && options.maxRssBytes > 0
        ? Math.trunc(options.maxRssBytes)
        : 0;
    this.#autoGcIntervalMs =
      typeof options.autoGcIntervalMs === "number" &&
      Number.isFinite(options.autoGcIntervalMs) &&
      options.autoGcIntervalMs > 0
        ? Math.trunc(options.autoGcIntervalMs)
        : 0;
  }

  start(): void {
    if (this.#closed) return;
    const recovered = this.#store.recoverInflightJobsWithDag(this.#now());
    for (const cascaded of recovered.dag.cascaded) {
      this.#settleWaiters(cascaded);
      this.#notifyJobSettled(cascaded);
    }
    this.#syncMeshMonitors();
    this.#emitPins();
    if (!this.#disableTimers) {
      this.#timer = setInterval(() => void this.#tick(), this.#tickMs);
      this.#timer.unref();
      this.wake();
    }
  }

  #isShuttingDown(): boolean {
    return this.#closed || Boolean(this.#options.isClosing?.());
  }

  wake(): void {
    if (this.#isShuttingDown() || this.#wakeQueued || this.#disableTimers) return;
    this.#wakeQueued = true;
    queueMicrotask(() => {
      this.#wakeQueued = false;
      if (!this.#isShuttingDown()) void this.#tick();
    });
  }

  async stepOnce(): Promise<void> {
    if (this.#closed) return;
    const before = new Set(this.#activeJobs.keys());
    await this.#tick();
    const newlyStarted: Array<Promise<void>> = [];
    for (const [id, task] of this.#activeJobs) {
      if (!before.has(id)) newlyStarted.push(task);
    }
    if (newlyStarted.length > 0) {
      await Promise.allSettled(newlyStarted);
    }
  }

  processMeshEvent(event: MeshEvent): void {
    if (this.#closed) return;
    const actors = this.#store.listActors().filter((a) => a.enabled && a.definition.topics?.length);
    this.#handleMeshEvent(actors, event);
  }

  listBreakers(): DaemonFactoryBreakerState[] {
    return this.#store.listBreakers(
      this.#globalPolicy.spendWindowMs,
      this.#now(),
      (scopeKey) => this.#policyForScope(scopeKey),
    );
  }

  resetBreaker(scopeKey: string): boolean {
    const res = this.#store.resetBreakerDetailed(scopeKey, this.#now());
    if (res.recovered) this.#emitBreakerRecovered(res.recovered);
    return res.reset;
  }

  isBreakerOpen(scopeKey: string): boolean {
    return this.#store.isBreakerOpen(scopeKey, this.#now());
  }

  refreshExternalChanges(): void {
    this.#syncMeshMonitors();
    this.#emitPins();
  }

  /** Subscribes to persisted factory events. Listener exceptions are swallowed. Returns an unsubscribe. */
  onFactoryEvent(listener: FactoryEventListener): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  /**
   * Persists an event, notifies listeners, and dispatches actor turns to subscribed actors.
   * Never throws; returns undefined if the event could not be persisted.
   */
  emitFactoryEvent(input: FactoryEventInput): DaemonFactoryEvent | undefined {
    if (this.#closed) return undefined;
    let event: DaemonFactoryEvent;
    try {
      event = this.#store.appendFactoryEvent(input, this.#now());
    } catch {
      return undefined;
    }
    for (const listener of [...this.#eventListeners]) {
      try {
        listener(event);
      } catch {
        // Listener failures never affect the engine.
      }
    }
    try {
      this.#dispatchEventToActors(event);
    } catch {
      // Dispatch failures never surface out of emit.
    }
    return event;
  }

  /** Entry point for events produced outside the engine (server, worktree, decisions). */
  emitExternalEvent(input: Omit<FactoryEventInput, "source"> & { source?: string }): DaemonFactoryEvent | undefined {
    return this.emitFactoryEvent({ ...input, source: input.source?.trim() || "external" });
  }

  listEvents(filter?: DaemonFactoryEventsFilter): DaemonFactoryEvent[] {
    return this.#store.listFactoryEvents(filter);
  }

  setActorEnabled(idOrName: string, enabled: boolean, cwd?: string): DaemonFactoryActor | undefined {
    const existing = this.#store.getActor(idOrName, cwd);
    if (!existing) return undefined;
    const actor = this.#store.setActorEnabled(existing.id, enabled, this.#now());
    this.#syncMeshMonitors();
    this.#emitPins();
    return actor;
  }

  getJobCheckpoint(id: string): DaemonFactoryJobCheckpoint | undefined {
    return this.#store.getJob(id)?.checkpoint;
  }

  /** Persists (or clears with null) the crash-resume checkpoint of a Claimed/Running job. */
  updateJobCheckpoint(id: string, checkpoint: DaemonFactoryJobCheckpoint | null): boolean {
    return this.#store.updateJobCheckpoint(id, checkpoint);
  }

  status(): DaemonFactoryStatusSnapshot {
    return {
      ...this.#store.statusSnapshot(
        this.#activeJobs.size,
        this.#maxConcurrent,
        this.#now(),
        this.#globalPolicy.spendWindowMs,
        this.#options.countParkedWorktrees?.(),
      ),
      ...(this.#lastRssBytes !== undefined ? { rssBytes: this.#lastRssBytes } : {}),
      ...(this.#maxRssBytes > 0
        ? { rssLimitBytes: this.#maxRssBytes, rssBackpressure: this.#rssBackpressureActive }
        : {}),
    };
  }

  enqueueJob(params: DaemonFactoryEnqueueParams): DaemonFactoryJob {
    const { triggerSource: _ignored, ...cleanParams } = params as DaemonFactoryEnqueueParams & {
      triggerSource?: unknown;
    };
    const job = this.#store.enqueueJob(cleanParams, this.#now());
    if (job.status === "DeadLetter" || job.status === "Cancelled") {
      this.#settleWaiters(job);
      this.#notifyJobSettled(job);
    }
    this.#emitPins();
    this.wake();
    return job;
  }

  getJob(id: string): DaemonFactoryJob | undefined {
    return this.#store.getJob(id);
  }

  listJobs(filter?: DaemonFactoryJobsFilter): DaemonFactoryJob[] {
    return this.#store.listJobs(filter);
  }

  retryJob(
    id: string,
    options?: { cascade?: boolean; originActorId?: string; hopDepth?: number },
  ): DaemonFactoryRetryResult {
    const { job, retriedDescendants } = this.#store.retryJobWithDag(id, options, this.#now());
    this.#emitJobEvent(job, "requeued");
    for (const descendant of retriedDescendants) this.#emitJobEvent(descendant, "requeued");
    this.#emitPins();
    this.wake();
    return options?.cascade ? { ...job, retriedDescendants: retriedDescendants.map((d) => d.id) } : job;
  }

  cancelJob(id: string): DaemonFactoryJob {
    const { job, dag } = this.#store.cancelJobWithDag(id, this.#now());
    this.#settleWaiters(job);
    this.#emitJobEvent(job, "cancelled");
    for (const cascaded of dag.cascaded) {
      this.#settleWaiters(cascaded);
      this.#notifyJobSettled(cascaded);
    }
    this.#emitPins();
    if (dag.promoted.length > 0) this.wake();
    return job;
  }

  upsertSchedule(params: DaemonFactoryScheduleUpsertParams): DaemonFactorySchedule {
    const schedule = this.#store.upsertSchedule(params, this.#now());
    this.#emitPins();
    this.wake();
    return schedule;
  }

  listSchedules(): DaemonFactorySchedule[] {
    return this.#store.listSchedules();
  }

  deleteSchedule(id: string): boolean {
    const deleted = this.#store.deleteSchedule(id);
    this.#emitPins();
    return deleted;
  }

  upsertActor(params: DaemonFactoryActorUpsertParams): DaemonFactoryActor {
    const actor = this.#store.upsertActor(params, this.#now());
    this.#syncMeshMonitors();
    this.#emitPins();
    return actor;
  }

  getActor(idOrName: string, cwd?: string): DaemonFactoryActor | undefined {
    return this.#store.getActor(idOrName, cwd);
  }

  listActors(cwd?: string): DaemonFactoryActor[] {
    return this.#store.listActors(cwd);
  }

  async deleteActor(idOrName: string, cwd?: string): Promise<boolean> {
    const removed = this.#store.deleteActor(idOrName, cwd);
    if (!removed) return false;
    this.#syncMeshMonitors();
    this.#emitPins();
    await this.#options.deleteActorConversation?.(removed.id).catch(() => undefined);
    return true;
  }

  tellActor(
    idOrName: string,
    message: string,
    data?: unknown,
    cwd?: string,
    originContext?: { originActorId?: string; hopDepth?: number },
  ): { actor: DaemonFactoryActor; job: DaemonFactoryJob } {
    const actor = this.#store.getActor(idOrName, cwd);
    if (!actor) throw new Error(`Unknown daemon factory actor: ${idOrName}`);
    const originActorId =
      typeof originContext?.originActorId === "string" && originContext.originActorId.trim()
        ? originContext.originActorId.trim()
        : undefined;
    const hopDepth =
      typeof originContext?.hopDepth === "number" && Number.isFinite(originContext.hopDepth) && originContext.hopDepth > 0
        ? Math.trunc(originContext.hopDepth)
        : undefined;
    const job = this.enqueueJob({
      kind: "actor_turn",
      actorId: actor.id,
      pool: `actor:${actor.id}`,
      cwd: actor.cwd,
      message,
      ...(data !== undefined ? { data } : {}),
      ...(originActorId || hopDepth !== undefined
        ? {
            payload: {
              ...(originActorId ? { originActorId } : {}),
              ...(hopDepth !== undefined ? { hopDepth } : {}),
            },
          }
        : {}),
    });
    return { actor, job };
  }

  async askActor(
    idOrName: string,
    message: string,
    data?: unknown,
    timeoutMs?: number,
    cwd?: string,
    originContext?: { originActorId?: string; hopDepth?: number },
  ): Promise<{ actor: DaemonFactoryActor; job: DaemonFactoryJob; result: unknown }> {
    const { actor, job } = this.tellActor(idOrName, message, data, cwd, originContext);
    const settled = await this.#waitForJob(job.id, timeoutMs ?? actor.definition.timeoutMs);
    if (settled.status !== "Completed") {
      throw new Error(settled.error ?? `Actor ${actor.name} turn ended with status ${settled.status}`);
    }
    return { actor, job: settled, result: settled.result };
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    for (const entry of this.#meshMonitors.values()) {
      entry.monitor.close();
    }
    this.#meshMonitors.clear();
    for (const [, waiters] of this.#jobWaiters) {
      for (const waiter of waiters) {
        waiter.reject(new Error("Daemon factory engine stopped"));
      }
    }
    this.#jobWaiters.clear();
    await Promise.allSettled([
      ...this.#activeJobs.values(),
      ...(this.#autoGcPromise ? [this.#autoGcPromise] : []),
    ]);
  }

  #emitPins(): void {
    try {
      this.#options.onPinsChanged?.(this.#store.countFactoryPins());
    } catch {
    }
  }

  #waitForJob(jobId: string, timeoutMs?: number): Promise<DaemonFactoryJob> {
    const current = this.#store.getJob(jobId);
    if (
      current &&
      (current.status === "Completed" || current.status === "DeadLetter" || current.status === "Cancelled")
    ) {
      return Promise.resolve(current);
    }
    return new Promise<DaemonFactoryJob>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
      };
      let set = this.#jobWaiters.get(jobId);
      if (!set) {
        set = new Set();
        this.#jobWaiters.set(jobId, set);
      }
      const waiter = {
        resolve: (job: DaemonFactoryJob) => {
          cleanup();
          resolve(job);
        },
        reject: (err: Error) => {
          cleanup();
          reject(err);
        },
      };
      set.add(waiter);
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          set?.delete(waiter);
          reject(new Error(`Timed out waiting for factory job ${jobId} after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
      }
    });
  }

  #emitJobEvent(job: DaemonFactoryJob, kind: JobEventKind): void {
    try {
      const isActorTurn = job.kind === "actor_turn";
      // actor_turn jobs never use factory.job.*: wildcard job subscribers must not see actor chatter.
      if (isActorTurn && kind === "requeued") return;
      const topic = isActorTurn
        ? kind === "completed"
          ? "factory.actor_turn.completed"
          : "factory.actor_turn.failed"
        : `factory.job.${kind}`;
      const actorId = typeof job.payload.actorId === "string" ? job.payload.actorId : undefined;
      const payloadOrigin = typeof job.payload.originActorId === "string" ? job.payload.originActorId : undefined;
      const originActorId = isActorTurn ? (actorId ?? payloadOrigin) : payloadOrigin;
      const rawHop = job.payload.hopDepth;
      const hopDepth = typeof rawHop === "number" && Number.isFinite(rawHop) && rawHop > 0 ? Math.trunc(rawHop) : 0;
      this.emitFactoryEvent({
        topic,
        source: "factory.engine",
        ...(job.triggerSource ? { scopeKey: job.triggerSource } : {}),
        jobId: job.id,
        ...(job.conversationId ? { conversationId: job.conversationId } : {}),
        cwd: job.cwd,
        ...(originActorId ? { originActorId } : {}),
        hopDepth,
        payload: {
          jobId: job.id,
          kind: job.kind,
          status: job.status,
          pool: job.pool,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          ...(actorId ? { actorId } : {}),
          ...(job.error ? { error: job.error } : {}),
          ...(job.triggerSource ? { triggerSource: job.triggerSource } : {}),
        },
      });
    } catch {
      // Event emission never breaks job lifecycle.
    }
  }

  #dispatchEventToActors(event: DaemonFactoryEvent): void {
    for (const actor of this.#store.listActors()) {
      if (!actor.enabled) continue;
      // Scope rule: an event with a cwd only reaches actors in that cwd, unless the actor has no meshRoot.
      if (event.cwd && actor.meshRoot && path.resolve(event.cwd) !== actor.cwd) continue;
      if (!shouldDispatchFactoryEventToActor(event, actor).dispatch) continue;
      const scopeKey = `factory:${actor.id}`;
      const matchedRepo = this.#store.findEnabledRepoForCwd(actor.cwd);
      const repoRoot = matchedRepo?.repoRoot ?? path.resolve(actor.cwd);
      const repoScopeKey = matchedRepo ? `repo:${matchedRepo.repoRoot}` : undefined;
      const triggered = this.#store.enqueueTriggeredJob(
        {
          kind: "actor_turn",
          actorId: actor.id,
          pool: `actor:${actor.id}`,
          cwd: actor.cwd,
          repoRoot,
          message: formatFactoryEventPrompt(event, actor),
          data: { topic: event.topic, factoryEventSeq: event.seq, factoryEventId: event.id },
          payload: { originActorId: actor.id, hopDepth: nextHopDepth(event) },
          idempotencyKey: `factory:${actor.id}:${event.seq}`,
          triggerSource: scopeKey,
        },
        {
          scopeKey,
          ...(repoScopeKey ? { repoScopeKey, repoPolicy: this.#globalPolicy } : {}),
          globalPolicy: this.#globalPolicy,
          scopePolicy: mergeBreakerPolicy(this.#globalPolicy, actor.definition.limits),
        },
        this.#now(),
      );
      for (const tripped of triggered.tripped) this.#emitBreakerTripped(tripped);
      if (triggered.enqueued) {
        this.#emitPins();
        this.wake();
      }
      this.#store.updateActorFactoryCursor(actor.id, event.seq);
    }
  }

  #notifyJobSettled(job: DaemonFactoryJob): void {
    if (job.status === "Completed") this.#emitJobEvent(job, "completed");
    else if (job.status === "DeadLetter") this.#emitJobEvent(job, "dead_letter");
    else if (job.status === "Cancelled") this.#emitJobEvent(job, "cancelled");
    try {
      this.#options.onJobSettled?.(job);
    } catch {
      // Never let notification observers break engine completion.
    }
  }

  #settleWaiters(job: DaemonFactoryJob): void {
    if (job.status !== "Completed" && job.status !== "DeadLetter" && job.status !== "Cancelled") return;
    const waiters = this.#jobWaiters.get(job.id);
    if (!waiters) return;
    this.#jobWaiters.delete(job.id);
    for (const waiter of waiters) waiter.resolve(job);
  }

  #repoBreakerScopeForRoot(repoRoot: string): string | undefined {
    const matched = this.#store.findEnabledRepoForCwd(repoRoot);
    return matched ? `repo:${matched.repoRoot}` : undefined;
  }

  #repoBreakerScopeForJob(job: DaemonFactoryJob): string | undefined {
    return this.#repoBreakerScopeForRoot(job.repoRoot ?? job.cwd);
  }

  #policyForScope(scopeKey: string): ResolvedFactoryBreakerPolicy {
    if (scopeKey.startsWith("schedule:")) {
      const schedule = this.#store.getSchedule(scopeKey.slice("schedule:".length));
      return mergeBreakerPolicy(this.#globalPolicy, schedule?.limits);
    }
    if (scopeKey.startsWith("mesh:") || scopeKey.startsWith("factory:")) {
      const actor = this.#store.getActor(scopeKey.slice(scopeKey.indexOf(":") + 1));
      return mergeBreakerPolicy(this.#globalPolicy, actor?.definition.limits);
    }
    return this.#globalPolicy;
  }

  #emitBreakerTripped(event: { scopeKey: string; reason: string; action: string; openUntil?: number }): void {
    try {
      this.#options.onBreakerTripped?.(event);
    } catch {
    }
    this.emitFactoryEvent({
      topic: "factory.breaker.tripped",
      source: "factory.breaker",
      scopeKey: event.scopeKey,
      payload: { ...event },
    });
  }

  #emitBreakerRecovered(event: BreakerRecoveredEvent): void {
    this.emitFactoryEvent({
      topic: "factory.breaker.recovered",
      source: "factory.breaker",
      scopeKey: event.scopeKey,
      payload: { ...event },
    });
  }

  #recordScopeOutcome(
    scopeKey: string,
    outcome: "completed" | "failed",
    policy: ResolvedFactoryBreakerPolicy,
    now: number,
  ): void {
    const res = this.#store.recordTriggerOutcome(scopeKey, outcome, policy, now);
    if (res.tripped) this.#emitBreakerTripped(res.tripped);
    if (res.recovered) this.#emitBreakerRecovered(res.recovered);
  }

  #checkScopeSpend(
    scopeKey: string,
    policy: ResolvedFactoryBreakerPolicy,
    now: number,
  ): void {
    const res = this.#store.checkSpendBreaker(scopeKey, policy, now);
    if (res.tripped) this.#emitBreakerTripped(res.tripped);
  }

  #maybeRunAutoGc(now: number, forceOnPressure: boolean): void {
    if (this.#closed || !this.#options.runAutoGc || this.#autoGcPromise) return;
    const periodicDue = this.#autoGcIntervalMs > 0 && now - this.#lastPeriodicGcAt >= this.#autoGcIntervalMs;
    const pressureDue = forceOnPressure && now - this.#lastPressureGcAt >= AUTO_GC_PRESSURE_COOLDOWN_MS;
    if (!periodicDue && !pressureDue) return;
    if (periodicDue) this.#lastPeriodicGcAt = now;
    if (pressureDue) this.#lastPressureGcAt = now;
    let gcTask: Promise<void> | undefined;
    gcTask = (async () => {
      try {
        await this.#options.runAutoGc?.();
      } catch {
        // Keep engine tick resilient if auto-GC fails.
      } finally {
        if (this.#autoGcPromise === gcTask) {
          this.#autoGcPromise = undefined;
        }
      }
    })();
    this.#autoGcPromise = gcTask;
  }

  async #checkRssBackpressure(_now: number): Promise<boolean> {
    if (this.#maxRssBytes <= 0 || !this.#options.measureRssBytes) return false;
    try {
      const measured = await this.#options.measureRssBytes();
      if (typeof measured !== "number" || !Number.isFinite(measured) || measured < 0) {
        return this.#rssBackpressureActive;
      }
      this.#lastRssBytes = measured;
      const lowBytes = defaultRssLowWatermark(this.#maxRssBytes);
      const step = stepDaemonRssBackpressure({
        active: this.#rssBackpressureActive,
        measuredBytes: Math.trunc(measured),
        maxBytes: this.#maxRssBytes,
        lowBytes,
      });
      const nextActive = step.active;
      if (step.changed) {
        this.#rssBackpressureActive = nextActive;
        try {
          this.#options.onRssBackpressureChanged?.({
            active: nextActive,
            rssBytes: measured,
            limitBytes: this.#maxRssBytes,
          });
        } catch {
          // Never let backpressure observers break engine tick.
        }
        this.emitFactoryEvent({
          topic: nextActive ? "factory.backpressure.active" : "factory.backpressure.cleared",
          source: "factory.backpressure",
          payload: { rssBytes: measured, limitBytes: this.#maxRssBytes, lowBytes },
        });
      }
      return nextActive;
    } catch {
      return this.#rssBackpressureActive;
    }
  }

  async #tick(): Promise<void> {
    if (this.#isShuttingDown() || this.#ticking) return;
    this.#ticking = true;
    try {
      const now = this.#now();
      const claimPaused = this.#options.isClaimPaused?.() === true;
      const dueSchedules = claimPaused ? [] : this.#store.claimDueSchedules(now);
      for (const { schedule, dueAt } of dueSchedules) {
        const scopeKey = `schedule:${schedule.id}`;
        const matchedRepo = this.#store.findEnabledRepoForCwd(schedule.cwd);
        const repoRoot = matchedRepo?.repoRoot ?? path.resolve(schedule.cwd);
        const repoScopeKey = matchedRepo ? `repo:${matchedRepo.repoRoot}` : undefined;
        const scopePolicy = mergeBreakerPolicy(this.#globalPolicy, schedule.limits);
        const triggered = this.#store.enqueueTriggeredJob(
          {
            kind: schedule.jobKind,
            payload: schedule.payload,
            pool: schedule.pool,
            priority: schedule.priority,
            maxAttempts: schedule.maxAttempts,
            cwd: schedule.cwd,
            repoRoot,
            idempotencyKey: `sched:${schedule.id}:${dueAt}`,
            triggerSource: scopeKey,
          },
          {
            scopeKey,
            ...(repoScopeKey ? { repoScopeKey, repoPolicy: this.#globalPolicy } : {}),
            globalPolicy: this.#globalPolicy,
            scopePolicy,
          },
          now,
        );
        for (const event of triggered.tripped) {
          this.#emitBreakerTripped(event);
        }
      }
      for (const requeued of this.#store.requeueDueRetries(now)) this.#emitJobEvent(requeued, "requeued");
      const dag = this.#store.reconcileWaitingDeps(now);
      for (const cascaded of dag.cascaded) {
        this.#settleWaiters(cascaded);
        this.#notifyJobSettled(cascaded);
      }

      this.#maybeRunAutoGc(now, false);

      const rssThrottled = await this.#checkRssBackpressure(now);
      if (this.#isShuttingDown()) return;
      if (rssThrottled) {
        this.#maybeRunAutoGc(now, true);
      } else if (this.#options.isClaimPaused?.() !== true) {
        const availableSlots = this.#maxConcurrent - this.#activeJobs.size;
        if (availableSlots > 0) {
          const claimed = this.#store.claimNextDueJobs(availableSlots, now, this.#activePools);
          for (const job of claimed) {
            this.#dispatchJob(job);
          }
        }
      }
      this.#emitPins();
    } catch {
      // Keep engine tick resilient across transient SQLite busy windows.
    } finally {
      this.#ticking = false;
    }
  }

  #dispatchJob(job: DaemonFactoryJob): void {
    if (job.pool !== "default") this.#activePools.add(job.pool);
    const task = (async () => {
      const running = this.#store.markJobRunning(job.id, job.conversationId, this.#now());
      if (!running) return;
      try {
        let outcome: { conversationId?: string; result: unknown; costUsd?: number };
        if (running.kind === "actor_turn") {
          const actorId = typeof running.payload.actorId === "string" ? running.payload.actorId : "";
          const actor = this.#store.getActor(actorId);
          if (!actor) throw new Error(`Missing daemon factory actor ${actorId}`);
          this.#store.updateActorStatus(actor.id, "running", null, this.#now(), this.#now());
          try {
            outcome = await this.#options.runActorTurn(actor, running);
            this.#store.updateActorStatus(actor.id, "idle", null, this.#now(), this.#now());
          } catch (error) {
            if (this.#isShuttingDown()) {
              this.#store.updateActorStatus(actor.id, "idle", null, this.#now(), this.#now());
            } else {
              const msg = error instanceof Error ? error.message : String(error);
              this.#store.updateActorStatus(actor.id, "error", msg, this.#now(), this.#now());
            }
            throw error;
          }
        } else {
          outcome = await this.#options.runPromptJob(running);
        }
        const settledAt = this.#now();
        const costUsd = extractOutcomeCostUsd(outcome);
        const { job: completed, dag } = this.#store.completeJobWithDag(
          running.id,
          outcome.result,
          outcome.conversationId,
          settledAt,
          costUsd,
        );
        if (completed) {
          const repoScopeKey = this.#repoBreakerScopeForJob(completed);
          this.#recordScopeOutcome("global", "completed", this.#globalPolicy, settledAt);
          if (repoScopeKey) {
            this.#recordScopeOutcome(repoScopeKey, "completed", this.#globalPolicy, settledAt);
          }
          if (completed.triggerSource) {
            this.#recordScopeOutcome(
              completed.triggerSource,
              "completed",
              this.#policyForScope(completed.triggerSource),
              settledAt,
            );
          }
          this.#settleWaiters(completed);
          if (completed.status === "Completed") this.#notifyJobSettled(completed);
        }
        for (const cascaded of dag.cascaded) {
          this.#settleWaiters(cascaded);
          this.#notifyJobSettled(cascaded);
        }
      } catch (error) {
        if (this.#isShuttingDown()) {
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        const costUsd =
          error && typeof error === "object"
            ? extractPositiveCostUsd((error as { costUsd?: unknown }).costUsd)
            : undefined;
        const settledAt = this.#now();
        const { job: failed, dag } = this.#store.failJobWithDag(
          running.id,
          msg,
          (attempts) => Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.max(0, attempts - 1)),
          settledAt,
          costUsd,
        );
        if (failed) {
          const repoScopeKey = this.#repoBreakerScopeForJob(failed);
          if (failed.status === "DeadLetter") {
            if (repoScopeKey) {
              const globalSpend = this.#store.checkSpendBreaker("global", this.#globalPolicy, settledAt);
              if (globalSpend.tripped) {
                this.#emitBreakerTripped(globalSpend.tripped);
              } else if (globalSpend.breaker.state === "half_open") {
                this.#recordScopeOutcome("global", "failed", this.#globalPolicy, settledAt);
              }
              this.#recordScopeOutcome(repoScopeKey, "failed", this.#globalPolicy, settledAt);
            } else {
              this.#recordScopeOutcome("global", "failed", this.#globalPolicy, settledAt);
            }
            if (failed.triggerSource) {
              this.#recordScopeOutcome(
                failed.triggerSource,
                "failed",
                this.#policyForScope(failed.triggerSource),
                settledAt,
              );
            }
            this.#settleWaiters(failed);
            this.#notifyJobSettled(failed);
          } else if (failed.status === "RetryWait") {
            this.#emitJobEvent(failed, "failed");
            this.#checkScopeSpend("global", this.#globalPolicy, settledAt);
            if (repoScopeKey) {
              this.#checkScopeSpend(repoScopeKey, this.#globalPolicy, settledAt);
            }
            if (failed.triggerSource) {
              this.#checkScopeSpend(
                failed.triggerSource,
                this.#policyForScope(failed.triggerSource),
                settledAt,
              );
            }
          }
        }
        for (const cascaded of dag.cascaded) {
          this.#settleWaiters(cascaded);
          this.#notifyJobSettled(cascaded);
        }
      } finally {
        this.#activeJobs.delete(job.id);
        if (job.pool !== "default") this.#activePools.delete(job.pool);
        if (!this.#isShuttingDown()) {
          this.#emitPins();
          this.wake();
        }
      }
    })();
    this.#activeJobs.set(job.id, task);
  }

  #syncMeshMonitors(): void {
    if (this.#closed) return;
    const grouped = new Map<string, DaemonFactoryActor[]>();
    for (const actor of this.#store.listActors()) {
      if (!actor.enabled || !actor.definition.topics?.length) continue;
      const meshRoot = path.resolve(actor.meshRoot ?? path.join(actor.cwd, ".pi", "fabric", "mesh"));
      let list = grouped.get(meshRoot);
      if (!list) {
        list = [];
        grouped.set(meshRoot, list);
      }
      list.push(actor);
    }

    for (const [root, entry] of [...this.#meshMonitors]) {
      if (!grouped.has(root)) {
        entry.monitor.close();
        this.#meshMonitors.delete(root);
      }
    }

    for (const [meshRoot, actors] of grouped) {
      const existing = this.#meshMonitors.get(meshRoot);
      if (existing) {
        existing.actors = actors;
        continue;
      }
      const meshStore = new MeshStore(
        meshRoot,
        256 * 1024,
        1_000,
      );
      const cursorHash = createHash("sha256").update(meshRoot).digest("hex").slice(0, 12);
      const cursorPath = path.join(this.#stateDir, "factory-mesh-cursors", `${cursorHash}.json`);
      const entry = {
        store: meshStore,
        actors,
        monitor: undefined as unknown as ActorMeshMonitor,
      };
      const monitor = new ActorMeshMonitor(
        meshStore,
        {
          enabled: true,
          actorPollMs: DEFAULT_FABRIC_CONFIG.mesh.actorPollMs,
          maxReadEvents: DEFAULT_FABRIC_CONFIG.mesh.maxReadEvents,
        },
        {
          cursorPath,
          beforePoll: () => !this.#closed && entry.actors.some((a) => a.enabled),
          onEvent: (event) => this.#handleMeshEvent(entry.actors, event),
        },
      );
      entry.monitor = monitor;
      this.#meshMonitors.set(meshRoot, entry);
      if (!this.#disableTimers) {
        monitor.start();
      }
    }
  }

  #handleMeshEvent(actors: readonly DaemonFactoryActor[], event: MeshEvent): void {
    const now = this.#now();
    for (const actor of actors) {
      if (!actor.enabled || !actor.definition.topics?.length) continue;
      if (event.from.id === actor.id || event.from.id === `actor:${actor.id}`) continue;
      if (!actor.definition.topics.some((pattern) => matchFactoryTopic(pattern, event.topic))) continue;
      const scopeKey = `mesh:${actor.id}`;
      const currentActor = this.#store.getActor(actor.id) ?? actor;
      if (currentActor.cursorSeq !== undefined && event.sequence <= currentActor.cursorSeq) {
        continue;
      }
      const scopePolicy = mergeBreakerPolicy(this.#globalPolicy, actor.definition.limits);
      const message = event.text ?? `Mesh event on ${event.topic} from ${event.from.name}`;
      const matchedRepo = this.#store.findEnabledRepoForCwd(actor.cwd);
      const repoRoot = matchedRepo?.repoRoot ?? path.resolve(actor.cwd);
      const repoScopeKey = matchedRepo ? `repo:${matchedRepo.repoRoot}` : undefined;
      const triggered = this.#store.enqueueTriggeredJob(
        {
          kind: "actor_turn",
          actorId: actor.id,
          pool: `actor:${actor.id}`,
          cwd: actor.cwd,
          repoRoot,
          message,
          data: event.data !== undefined ? { topic: event.topic, data: event.data, from: event.from } : { topic: event.topic, from: event.from },
          idempotencyKey: `mesh:${actor.id}:${event.sequence}`,
          triggerSource: scopeKey,
        },
        {
          scopeKey,
          ...(repoScopeKey ? { repoScopeKey, repoPolicy: this.#globalPolicy } : {}),
          globalPolicy: this.#globalPolicy,
          scopePolicy,
        },
        now,
      );
      for (const tripped of triggered.tripped) {
        this.#emitBreakerTripped(tripped);
      }
      if (triggered.enqueued) {
        this.#emitPins();
        this.wake();
      }
      this.#store.updateActorCursor(
        actor.id,
        currentActor.cursorOffset ?? 0,
        event.sequence,
        now,
      );
    }
  }
}
