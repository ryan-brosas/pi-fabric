import { createHash } from "node:crypto";
import path from "node:path";
import { ActorMeshMonitor } from "../actors/mesh-monitor.js";
import { DEFAULT_FABRIC_CONFIG } from "../config.js";
import { MeshStore, type MeshEvent } from "../mesh/store.js";
import type { DaemonFactoryStore } from "./factory-store.js";
import type {
  DaemonFactoryActor,
  DaemonFactoryActorUpsertParams,
  DaemonFactoryEnqueueParams,
  DaemonFactoryJob,
  DaemonFactoryJobsFilter,
  DaemonFactorySchedule,
  DaemonFactoryScheduleUpsertParams,
  DaemonFactoryStatusSnapshot,
} from "./protocol.js";

export interface DaemonFactoryEngineOptions {
  store: DaemonFactoryStore;
  stateDir: string;
  maxConcurrent?: number;
  tickMs?: number;
  runPromptJob(job: DaemonFactoryJob): Promise<{ conversationId?: string; result: unknown }>;
  runActorTurn(actor: DaemonFactoryActor, job: DaemonFactoryJob): Promise<{ conversationId?: string; result: unknown }>;
  deleteActorConversation?(actorId: string): Promise<void>;
  onPinsChanged?(pins: number): void;
  onJobSettled?(job: DaemonFactoryJob): void;
}

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_TICK_MS = 500;
const MAX_BACKOFF_MS = 60_000;

function topicMatches(patterns: readonly string[], topic: string): boolean {
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern === "*" || pattern === topic) return true;
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (topic.startsWith(prefix)) return true;
    }
  }
  return false;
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
  readonly #options: DaemonFactoryEngineOptions;
  readonly #activeJobs = new Map<string, Promise<void>>();
  readonly #activePools = new Set<string>();
  readonly #jobWaiters = new Map<string, Set<{ resolve: (job: DaemonFactoryJob) => void; reject: (err: Error) => void }>>();
  readonly #meshMonitors = new Map<string, { monitor: ActorMeshMonitor; store: MeshStore; actors: DaemonFactoryActor[] }>();
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;
  #wakeQueued = false;
  #closed = false;

  constructor(options: DaemonFactoryEngineOptions) {
    this.#store = options.store;
    this.#stateDir = options.stateDir;
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.#tickMs = Math.max(25, options.tickMs ?? DEFAULT_TICK_MS);
    this.#options = options;
  }

  start(): void {
    if (this.#closed) return;
    this.#store.recoverInflightJobs(Date.now());
    this.#syncMeshMonitors();
    this.#emitPins();
    this.#timer = setInterval(() => void this.#tick(), this.#tickMs);
    this.#timer.unref();
    this.wake();
  }

  wake(): void {
    if (this.#closed || this.#wakeQueued) return;
    this.#wakeQueued = true;
    queueMicrotask(() => {
      this.#wakeQueued = false;
      if (!this.#closed) void this.#tick();
    });
  }

  status(): DaemonFactoryStatusSnapshot {
    return this.#store.statusSnapshot(this.#activeJobs.size, this.#maxConcurrent);
  }

  enqueueJob(params: DaemonFactoryEnqueueParams): DaemonFactoryJob {
    const job = this.#store.enqueueJob(params);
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

  retryJob(id: string): DaemonFactoryJob {
    const job = this.#store.retryJob(id);
    this.#emitPins();
    this.wake();
    return job;
  }

  cancelJob(id: string): DaemonFactoryJob {
    const job = this.#store.cancelJob(id);
    this.#settleWaiters(job);
    this.#emitPins();
    return job;
  }

  upsertSchedule(params: DaemonFactoryScheduleUpsertParams): DaemonFactorySchedule {
    const schedule = this.#store.upsertSchedule(params);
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
    const actor = this.#store.upsertActor(params);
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
  ): { actor: DaemonFactoryActor; job: DaemonFactoryJob } {
    const actor = this.#store.getActor(idOrName, cwd);
    if (!actor) throw new Error(`Unknown daemon factory actor: ${idOrName}`);
    const job = this.enqueueJob({
      kind: "actor_turn",
      actorId: actor.id,
      pool: `actor:${actor.id}`,
      cwd: actor.cwd,
      message,
      ...(data !== undefined ? { data } : {}),
    });
    return { actor, job };
  }

  async askActor(
    idOrName: string,
    message: string,
    data?: unknown,
    timeoutMs?: number,
    cwd?: string,
  ): Promise<{ actor: DaemonFactoryActor; job: DaemonFactoryJob; result: unknown }> {
    const { actor, job } = this.tellActor(idOrName, message, data, cwd);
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
    await Promise.allSettled([...this.#activeJobs.values()]);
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

  #notifyJobSettled(job: DaemonFactoryJob): void {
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

  async #tick(): Promise<void> {
    if (this.#closed || this.#ticking) return;
    this.#ticking = true;
    try {
      const now = Date.now();
      const dueSchedules = this.#store.claimDueSchedules(now);
      for (const { schedule, dueAt } of dueSchedules) {
        this.#store.enqueueJob(
          {
            kind: schedule.jobKind,
            payload: schedule.payload,
            pool: schedule.pool,
            priority: schedule.priority,
            maxAttempts: schedule.maxAttempts,
            cwd: schedule.cwd,
            idempotencyKey: `sched:${schedule.id}:${dueAt}`,
          },
          now,
        );
      }
      this.#store.requeueDueRetries(now);

      const availableSlots = this.#maxConcurrent - this.#activeJobs.size;
      if (availableSlots > 0) {
        const claimed = this.#store.claimNextDueJobs(availableSlots, now, this.#activePools);
        for (const job of claimed) {
          this.#dispatchJob(job);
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
      const running = this.#store.markJobRunning(job.id, job.conversationId);
      if (!running) return;
      try {
        let outcome: { conversationId?: string; result: unknown };
        if (running.kind === "actor_turn") {
          const actorId = typeof running.payload.actorId === "string" ? running.payload.actorId : "";
          const actor = this.#store.getActor(actorId);
          if (!actor) throw new Error(`Missing daemon factory actor ${actorId}`);
          this.#store.updateActorStatus(actor.id, "running", null, Date.now());
          try {
            outcome = await this.#options.runActorTurn(actor, running);
            this.#store.updateActorStatus(actor.id, "idle", null, Date.now());
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.#store.updateActorStatus(actor.id, "error", msg, Date.now());
            throw error;
          }
        } else {
          outcome = await this.#options.runPromptJob(running);
        }
        const completed = this.#store.completeJob(running.id, outcome.result, outcome.conversationId);
        if (completed) {
          this.#settleWaiters(completed);
          if (completed.status === "Completed") this.#notifyJobSettled(completed);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const failed = this.#store.failJob(
          running.id,
          msg,
          (attempts) => Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.max(0, attempts - 1)),
        );
        if (failed) {
          this.#settleWaiters(failed);
          if (failed.status === "DeadLetter") this.#notifyJobSettled(failed);
        }
      } finally {
        this.#activeJobs.delete(job.id);
        if (job.pool !== "default") this.#activePools.delete(job.pool);
        this.#emitPins();
        this.wake();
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
      monitor.start();
    }
  }

  #handleMeshEvent(actors: readonly DaemonFactoryActor[], event: MeshEvent): void {
    for (const actor of actors) {
      if (!actor.enabled || !actor.definition.topics?.length) continue;
      if (event.from.id === actor.id || event.from.id === `actor:${actor.id}`) continue;
      if (!topicMatches(actor.definition.topics, event.topic)) continue;
      const message = event.text ?? `Mesh event on ${event.topic} from ${event.from.name}`;
      this.enqueueJob({
        kind: "actor_turn",
        actorId: actor.id,
        pool: `actor:${actor.id}`,
        cwd: actor.cwd,
        message,
        data: event.data !== undefined ? { topic: event.topic, data: event.data, from: event.from } : { topic: event.topic, from: event.from },
        idempotencyKey: `mesh:${actor.id}:${event.sequence}`,
      });
      this.#store.updateActorCursor(actor.id, this.#store.getActor(actor.id)?.cursorOffset ?? 0, event.sequence);
    }
  }
}
