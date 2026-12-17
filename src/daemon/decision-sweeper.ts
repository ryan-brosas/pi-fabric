import path from "node:path";
import {
  DecisionStore,
  onLocalDecisionChange,
  type DecisionChange,
  type DecisionRecord,
  type DecisionStatus,
} from "../decisions/store.js";
import { MeshStore } from "../mesh/store.js";

interface TrackedDecisionRoot {
  readonly key: string;
  readonly cwd: string;
  readonly meshRoot: string;
  readonly store: DecisionStore;
  readonly unsub: () => void;
}

interface DecisionSweepEvent {
  change: DecisionChange;
  cwd: string;
  meshRoot: string;
  record: DecisionRecord;
}

interface DaemonDecisionSweeperOptions {
  intervalMs: number;
  maxAdhocRoots?: number;
  now?: () => number;
  onEvent: (event: DecisionSweepEvent) => void;
}

const MAX_EMITTED_KEYS = 512;
const DEFAULT_MAX_ADHOC_ROOTS = 32;

const rootKeyOf = (meshRoot: string): string => {
  const resolved = path.resolve(meshRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const eventDedupKey = (change: DecisionChange, record: DecisionRecord): string =>
  `${record.id}:${change}:${record.escalation?.hop ?? 0}`;

/**
 * Tracks active project decision meshes (both pinned watched repos and an
 * LRU-bounded set of ad-hoc repos), actively sweeps expired/escalating
 * deadlines without waiting for a reader, and deduplicates emitted events.
 */
export class DaemonDecisionSweeper {
  readonly #intervalMs: number;
  readonly #maxAdhocRoots: number;
  readonly #now: () => number;
  readonly #onEvent: (event: DecisionSweepEvent) => void;
  readonly #pinned = new Map<string, TrackedDecisionRoot>();
  readonly #adhoc = new Map<string, TrackedDecisionRoot>();
  readonly #emittedKeys = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #sweeping = false;
  #closed = false;

  constructor(options: DaemonDecisionSweeperOptions) {
    this.#intervalMs = Math.max(0, Math.trunc(options.intervalMs));
    this.#maxAdhocRoots = Math.max(1, Math.trunc(options.maxAdhocRoots ?? DEFAULT_MAX_ADHOC_ROOTS));
    this.#now = options.now ?? Date.now;
    this.#onEvent = options.onEvent;
  }

  start(): void {
    if (this.#closed || this.#timer || this.#intervalMs <= 0) return;
    this.#timer = setInterval(() => {
      void this.sweepNow();
    }, this.#intervalMs);
    this.#timer.unref();
  }

  pinRoot(cwd: string, meshRoot?: string): { store: DecisionStore; cwd: string; meshRoot: string } {
    const { key, resolvedCwd, resolvedMesh } = this.#normalizeTarget(cwd, meshRoot);
    const existingPinned = this.#pinned.get(key);
    if (existingPinned) {
      return { store: existingPinned.store, cwd: existingPinned.cwd, meshRoot: existingPinned.meshRoot };
    }
    const existingAdhoc = this.#adhoc.get(key);
    if (existingAdhoc) {
      this.#adhoc.delete(key);
      this.#pinned.set(key, existingAdhoc);
      return { store: existingAdhoc.store, cwd: existingAdhoc.cwd, meshRoot: existingAdhoc.meshRoot };
    }
    const created = this.#createEntry(key, resolvedCwd, resolvedMesh);
    this.#pinned.set(key, created);
    return { store: created.store, cwd: created.cwd, meshRoot: created.meshRoot };
  }

  unpinRoot(cwd: string, meshRoot?: string): void {
    const { key } = this.#normalizeTarget(cwd, meshRoot);
    const existing = this.#pinned.get(key);
    if (!existing) return;
    this.#pinned.delete(key);
    try {
      existing.unsub();
    } catch {
      // Ignore cleanup error during unpin.
    }
  }

  trackRoot(cwdInput?: string, meshRoot?: string): { store: DecisionStore; cwd: string; meshRoot: string } {
    const { key, resolvedCwd, resolvedMesh } = this.#normalizeTarget(cwdInput, meshRoot);
    const pinned = this.#pinned.get(key);
    if (pinned) {
      return { store: pinned.store, cwd: pinned.cwd, meshRoot: pinned.meshRoot };
    }
    const adhoc = this.#adhoc.get(key);
    if (adhoc) {
      this.#adhoc.delete(key);
      this.#adhoc.set(key, adhoc);
      return { store: adhoc.store, cwd: adhoc.cwd, meshRoot: adhoc.meshRoot };
    }
    if (this.#adhoc.size >= this.#maxAdhocRoots) {
      const oldestKey = this.#adhoc.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.#adhoc.get(oldestKey);
        this.#adhoc.delete(oldestKey);
        try {
          oldest?.unsub();
        } catch {
          // Ignore listener cleanup errors on LRU eviction.
        }
      }
    }
    const created = this.#createEntry(key, resolvedCwd, resolvedMesh);
    this.#adhoc.set(key, created);
    return { store: created.store, cwd: created.cwd, meshRoot: created.meshRoot };
  }

  emitRaised(meshRoot: string, cwd: string, record: DecisionRecord): void {
    if (this.#closed) return;
    const tracked = this.trackRoot(cwd, meshRoot);
    this.#emit("raised", tracked.meshRoot, tracked.cwd, record);
  }

  async sweepNow(): Promise<number> {
    if (this.#closed || this.#sweeping) return 0;
    this.#sweeping = true;
    try {
      let processed = 0;
      const entries = [...this.#pinned.values(), ...this.#adhoc.values()];
      for (const entry of entries) {
        if (this.#closed) break;
        const changes = await entry.store.sweepDeadlines().catch(() => []);
        for (const item of changes) {
          this.#emit(item.change, entry.meshRoot, entry.cwd, item.record);
          processed += 1;
        }
      }
      return processed;
    } finally {
      this.#sweeping = false;
    }
  }

  async listAcrossRepos(
    filter: { status?: DecisionStatus; limit?: number } = {},
  ): Promise<Array<{ record: DecisionRecord; cwd: string }>> {
    const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)));
    const entries = [...this.#pinned.values(), ...this.#adhoc.values()];
    const perRepoResults = await Promise.all(
      entries.map(async (entry) => {
        const records = await entry.store
          .list({
            ...(filter.status ? { status: filter.status } : {}),
            limit,
          })
          .catch(() => [] as DecisionRecord[]);
        return records.map((record) => ({ record, cwd: entry.cwd }));
      }),
    );

    const deduped = new Map<string, { record: DecisionRecord; cwd: string }>();
    for (const batch of perRepoResults) {
      for (const item of batch) {
        if (!deduped.has(item.record.id)) {
          deduped.set(item.record.id, item);
        }
      }
    }

    return [...deduped.values()]
      .sort(
        (left, right) =>
          right.record.createdAt - left.record.createdAt ||
          left.record.id.localeCompare(right.record.id),
      )
      .slice(0, limit);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    for (const entry of [...this.#pinned.values(), ...this.#adhoc.values()]) {
      try {
        entry.unsub();
      } catch {
        // Ignore shutdown cleanup errors.
      }
    }
    this.#pinned.clear();
    this.#adhoc.clear();
    this.#emittedKeys.clear();
  }

  #normalizeTarget(
    cwdInput?: string,
    meshRoot?: string,
  ): { key: string; resolvedCwd: string; resolvedMesh: string } {
    const resolvedCwd = path.resolve(cwdInput && cwdInput.trim() ? cwdInput : process.cwd());
    const resolvedMesh = path.resolve(meshRoot ?? path.join(resolvedCwd, ".pi", "fabric", "mesh"));
    return { key: rootKeyOf(resolvedMesh), resolvedCwd, resolvedMesh };
  }

  #createEntry(key: string, cwd: string, meshRoot: string): TrackedDecisionRoot {
    const store = new DecisionStore(
      new MeshStore(meshRoot, 256 * 1024, 1_000),
      { id: "daemon", name: "daemon", kind: "main" },
      this.#now,
    );
    const unsub = onLocalDecisionChange(meshRoot, (change, record) => {
      this.#emit(change, meshRoot, cwd, record);
    });
    return { key, cwd, meshRoot, store, unsub };
  }

  #emit(change: DecisionChange, meshRoot: string, cwd: string, record: DecisionRecord): void {
    if (this.#closed) return;
    const dedup = eventDedupKey(change, record);
    if (this.#emittedKeys.has(dedup)) return;
    if (this.#emittedKeys.size >= MAX_EMITTED_KEYS) {
      const oldest = this.#emittedKeys.values().next().value;
      if (oldest !== undefined) this.#emittedKeys.delete(oldest);
    }
    this.#emittedKeys.add(dedup);
    try {
      this.#onEvent({ change, cwd, meshRoot, record });
    } catch {
      // Listener errors never break decision sweeping.
    }
  }
}
