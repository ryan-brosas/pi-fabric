// Configuration reads must not import the process store or monitor engine.
export const DEFAULT_SHELL_HANG_MS = 120_000;
export const SHELL_HANG_MAX_MS = 600_000;
export const MAX_OBSERVATION_MS = 300_000;

interface BridgeWaitFloorInput {
  ref: string;
  provider: unknown;
  requested: unknown;
  budgetMs: number;
  maxRemainingMs: number;
  currentRemainingMs: number;
}

// A host bridge can park a tool call beyond Fabric's ordinary program
// deadline, so the enclosing deadline must cover the requested observation
// plus time to return its receipt, bounded by the remaining maxTimeoutMs
// headroom. Requests shorter than the starting budget or unable to raise the
// active deadline return undefined so neither short polls nor ceiling-clamped
// calls can renew the deadline.
export function bridgeWaitFloorMs(input: BridgeWaitFloorInput): number | undefined {
  if (input.ref !== "tasks.wait" || input.provider !== "antigravity") return undefined;
  const { requested, budgetMs, maxRemainingMs, currentRemainingMs } = input;
  if (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested < 1) {
    return undefined;
  }
  const capped = Math.min(requested, MAX_OBSERVATION_MS);
  if (capped < budgetMs) return undefined;
  const floor = Math.min(capped + 5_000, Math.floor(maxRemainingMs));
  return floor > currentRemainingMs ? floor : undefined;
}

// Tracks the execution-wide maxTimeoutMs ceiling across deadline updates and
// human-wait pauses so automatic bridge waits cannot stretch past maxTimeoutMs.
export class BridgeWaitBudget {
  #currentDeadlineAt: number | undefined;
  #maxDeadlineAt: number | undefined;
  #pausedAt: number | undefined;
  #pausedRemainingMs: number;

  constructor(
    readonly provider: unknown,
    readonly budgetMs: number,
    readonly maxTimeoutMs: number,
  ) {
    this.#pausedRemainingMs = budgetMs;
  }

  start(now = Date.now()): void {
    if (this.#maxDeadlineAt === undefined) {
      this.#maxDeadlineAt = now + this.maxTimeoutMs;
    }
    if (this.#currentDeadlineAt === undefined && this.#pausedAt === undefined) {
      this.#currentDeadlineAt = now + this.budgetMs;
    }
  }

  observeDeadline(next: number | undefined, now = Date.now()): void {
    if (next !== undefined && Number.isFinite(next)) {
      if (this.#maxDeadlineAt === undefined) {
        this.#maxDeadlineAt = now + this.maxTimeoutMs;
      } else if (this.#pausedAt !== undefined) {
        this.#maxDeadlineAt += Math.max(0, now - this.#pausedAt);
        this.#pausedAt = undefined;
      }
      this.#currentDeadlineAt = next;
      return;
    }
    if (this.#maxDeadlineAt !== undefined && this.#pausedAt === undefined) {
      this.#pausedAt = now;
      if (this.#currentDeadlineAt !== undefined) {
        this.#pausedRemainingMs = Math.max(0, this.#currentDeadlineAt - now);
      }
    }
    this.#currentDeadlineAt = undefined;
  }

  remainingMaxMs(now = Date.now()): number {
    const sampleAt = this.#pausedAt ?? now;
    return this.#maxDeadlineAt !== undefined
      ? Math.max(0, this.#maxDeadlineAt - sampleAt)
      : this.maxTimeoutMs;
  }

  floorFor(ref: string, requested: unknown, now = Date.now()): number | undefined {
    const sampleAt = this.#pausedAt ?? now;
    const currentRemainingMs =
      this.#currentDeadlineAt !== undefined
        ? Math.max(0, this.#currentDeadlineAt - sampleAt)
        : this.#pausedRemainingMs;
    return bridgeWaitFloorMs({
      ref,
      provider: this.provider,
      requested,
      budgetMs: this.budgetMs,
      maxRemainingMs: this.remainingMaxMs(now),
      currentRemainingMs,
    });
  }
}
