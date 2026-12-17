import path from "node:path";
import type { AgentWorktreeMergeResult } from "../agents/worktree-manager.js";
import type { DecisionRecord } from "../decisions/store.js";
import {
  decideDaemonFactoryHealer,
  type VerifiedFactoryHealerTrigger,
} from "../verified/daemon.js";
import type { FactoryEventInput, DaemonFactoryStore } from "./factory-store.js";
import type {
  DaemonFactoryEnqueueParams,
  DaemonFactoryEvent,
  DaemonFactoryJob,
} from "./protocol.js";

interface HealContext {
  targetKey: string;
  targetKind: "worktree" | "job";
  repoRoot: string;
  jobId?: string;
  conversationId?: string;
  trigger: VerifiedFactoryHealerTrigger;
  isHealerJob: boolean;
  errorSummary?: string;
  conflicts?: string[];
  verifyCommand?: string;
  verifyExitCode?: number;
  verifyOutputTail?: string;
}

interface DaemonFactoryHealerOptions {
  store: DaemonFactoryStore;
  enabled: boolean | (() => boolean);
  allowLlmHeal: boolean | (() => boolean);
  maxDeterministicAttempts: number | (() => number);
  maxLlmAttempts: number | (() => number);
  baseRetryDelayMs?: number;
  now?: () => number;
  isBreakerOpen: (scopeKey: string) => boolean;
  mergeWorktree: (params: {
    jobId?: string;
    conversationId?: string;
    autoRebase: boolean;
  }) => Promise<AgentWorktreeMergeResult>;
  retryJob: (jobId: string) => unknown;
  enqueueHealJob: (params: DaemonFactoryEnqueueParams) => DaemonFactoryJob;
  raiseDecision: (params: {
    cwd: string;
    title: string;
    body: string;
    options?: Array<{ id: string; label: string }>;
  }) => Promise<DecisionRecord>;
  emitEvent: (input: Omit<FactoryEventInput, "source"> & { source?: string }) => DaemonFactoryEvent | undefined;
}

const DEFAULT_BASE_RETRY_DELAY_MS = 15_000;
const MAX_RETRY_DELAY_MS = 300_000;

const TRANSIENT_ERROR_RE =
  /\b(429|502|503|504|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|rate[ _-]?limit|overloaded|temporarily unavailable|timed out|timeout|network error|socket hang up|sqlite_busy|database is locked)\b/i;

function readBoolOption(value: boolean | (() => boolean)): boolean {
  return typeof value === "function" ? Boolean(value()) : Boolean(value);
}

function readNatOption(value: number | (() => number), fallback: number): number {
  const raw = typeof value === "function" ? value() : value;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : fallback;
}

function isHealerPayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  if (payload.origin === "healer") return true;
  return typeof payload.healDepth === "number" && Number.isFinite(payload.healDepth) && payload.healDepth > 0;
}

function isTransientDeadLetterError(errorText?: string): boolean {
  return Boolean(errorText && TRANSIENT_ERROR_RE.test(errorText));
}

function parkReasonToTrigger(parkReason: unknown): VerifiedFactoryHealerTrigger | undefined {
  switch (parkReason) {
    case "dirty_parent":
      return "DirtyParent";
    case "diverged":
      return "Diverged";
    case "conflicts":
      return "Conflicts";
    case "post_merge_verify_failed":
      return "PostMergeVerifyFailed";
    default:
      return undefined;
  }
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function extractVerifyContext(raw: unknown): {
  verifyCommand?: string;
  verifyExitCode?: number;
  verifyOutputTail?: string;
} {
  if (typeof raw !== "object" || raw === null) return {};
  const obj = raw as Record<string, unknown>;
  return {
    ...(typeof obj.command === "string" ? { verifyCommand: obj.command } : {}),
    ...(typeof obj.exitCode === "number" && Number.isFinite(obj.exitCode)
      ? { verifyExitCode: Math.trunc(obj.exitCode) }
      : {}),
    ...(typeof obj.outputTail === "string" ? { verifyOutputTail: obj.outputTail } : {}),
  };
}

function buildHealPrompt(ctx: HealContext): string {
  const lines = [
    `Bounded self-heal task for ${ctx.targetKey} (${ctx.trigger}).`,
    `Repository: ${ctx.repoRoot}`,
  ];
  if (ctx.jobId) lines.push(`Original jobId: ${ctx.jobId}`);
  if (ctx.conversationId) lines.push(`ConversationId: ${ctx.conversationId}`);
  if (ctx.errorSummary) lines.push(`Failure summary: ${ctx.errorSummary}`);
  if (ctx.conflicts?.length) lines.push(`Conflicts: ${ctx.conflicts.join(", ")}`);
  if (ctx.verifyCommand) {
    lines.push(
      `Failed post-merge verify command: ${ctx.verifyCommand}${ctx.verifyExitCode !== undefined ? ` (exit ${ctx.verifyExitCode})` : ""}`,
    );
  }
  if (ctx.verifyOutputTail) {
    lines.push(`Verify output tail:\n${ctx.verifyOutputTail.slice(-1_500)}`);
  }
  lines.push("Diagnose the failure minimally, apply a focused fix, and ensure verification passes.");
  return lines.join("\n");
}

function buildEscalationDecision(ctx: HealContext, detAttempts: number, llmAttempts: number): {
  title: string;
  body: string;
} {
  const title = `Factory auto-heal escalated: ${ctx.trigger} (${ctx.targetKey})`.slice(0, 190);
  const parts = [
    `Target: ${ctx.targetKey}`,
    `Trigger: ${ctx.trigger}`,
    `Repo: ${ctx.repoRoot}`,
    ...(ctx.jobId ? [`Job ID: ${ctx.jobId}`] : []),
    ...(ctx.conversationId ? [`Conversation ID: ${ctx.conversationId}`] : []),
    `Attempts exhausted: deterministic=${detAttempts}, llm=${llmAttempts}`,
  ];
  if (ctx.errorSummary) parts.push(`Last error: ${ctx.errorSummary}`);
  if (ctx.conflicts?.length) parts.push(`Conflicts: ${ctx.conflicts.join(", ")}`);
  if (ctx.verifyCommand) {
    parts.push(
      `Verify command: ${ctx.verifyCommand}${ctx.verifyExitCode !== undefined ? ` (exit ${ctx.verifyExitCode})` : ""}`,
    );
  }
  if (ctx.verifyOutputTail) {
    parts.push(`Verify output tail:\n${ctx.verifyOutputTail.slice(-1_000)}`);
  }
  return {
    title,
    body: parts.join("\n").slice(0, 3_900),
  };
}

/**
 * Built-in factory immune system governed by `decideDaemonFactoryHealer`.
 * Responds to parked worktrees and dead-lettered jobs with bounded
 * deterministic retries, optional single-shot LLM repair, and deduplicated
 * operator decision escalations.
 */
export class DaemonFactoryHealer {
  readonly #options: DaemonFactoryHealerOptions;
  readonly #now: () => number;
  readonly #baseRetryDelayMs: number;
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #inFlight = new Set<string>();
  readonly #evaluating = new Set<string>();
  #closed = false;

  constructor(options: DaemonFactoryHealerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    const base = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
    this.#baseRetryDelayMs = Number.isFinite(base) && base >= 10 ? Math.trunc(base) : DEFAULT_BASE_RETRY_DELAY_MS;
  }

  handleEvent(event: DaemonFactoryEvent): void {
    if (this.#closed || !readBoolOption(this.#options.enabled)) return;

    if (event.topic === "factory.worktree.merged") {
      this.#handleMergedEvent(event);
      return;
    }

    if (event.topic === "factory.worktree.parked") {
      const convId = event.conversationId ?? (event.jobId ? `job:${event.jobId}` : undefined);
      if (!convId) return;
      const targetKey = `worktree:${convId}`;
      if (this.#inFlight.has(targetKey)) return;
      const trigger = parkReasonToTrigger(event.payload.parkReason);
      if (!trigger) return;
      const job = event.jobId ? this.#options.store.getJob(event.jobId) : undefined;
      const isHealerJob = isHealerPayload(job?.payload) || isHealerPayload(event.payload);
      const repoRoot = path.resolve(event.cwd ?? job?.repoRoot ?? job?.cwd ?? process.cwd());
      const conflicts = stringArray(event.payload.conflicts);
      const verifyCtx = extractVerifyContext(event.payload.postMergeVerify);
      const errorSummary =
        conflicts?.join(", ") ??
        (verifyCtx.verifyCommand
          ? `post-merge verify failed: ${verifyCtx.verifyCommand}`
          : String(event.payload.parkReason ?? trigger));
      void this.#evaluateAndAct({
        targetKey,
        targetKind: "worktree",
        repoRoot,
        ...(event.jobId ? { jobId: event.jobId } : {}),
        conversationId: convId,
        trigger,
        isHealerJob,
        errorSummary,
        ...(conflicts ? { conflicts } : {}),
        ...verifyCtx,
      });
      return;
    }

    if (event.topic === "factory.job.dead_letter") {
      if (event.payload.kind === "actor_turn" || !event.jobId) return;
      const job = this.#options.store.getJob(event.jobId);
      if (!job) return;
      const isHealerJob = isHealerPayload(job.payload);
      const errorSummary =
        job.error ?? (typeof event.payload.error === "string" ? event.payload.error : "Factory job dead-lettered");
      const trigger: VerifiedFactoryHealerTrigger = isTransientDeadLetterError(errorSummary)
        ? "DeadLetterTransient"
        : "DeadLetterCode";
      const repoRoot = path.resolve(job.repoRoot ?? job.cwd ?? event.cwd ?? process.cwd());
      void this.#evaluateAndAct({
        targetKey: `job:${job.id}`,
        targetKind: "job",
        repoRoot,
        jobId: job.id,
        ...(job.conversationId ? { conversationId: job.conversationId } : {}),
        trigger,
        isHealerJob,
        errorSummary,
      });
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const timer of this.#timers.values()) {
      clearTimeout(timer);
    }
    this.#timers.clear();
  }

  #handleMergedEvent(event: DaemonFactoryEvent): void {
    const convId = event.conversationId ?? (event.jobId ? `job:${event.jobId}` : undefined);
    const keys = [
      ...(convId ? [`worktree:${convId}`] : []),
      ...(event.jobId ? [`job:${event.jobId}`] : []),
    ];
    for (const key of keys) {
      this.#cancelTimer(key);
      const existing = this.#options.store.getHealState(key);
      if (existing && existing.status !== "resolved") {
        this.#options.store.upsertHealState(
          {
            targetKey: existing.targetKey,
            targetKind: existing.targetKind,
            repoRoot: existing.repoRoot,
            ...(existing.jobId ? { jobId: existing.jobId } : {}),
            ...(existing.conversationId ? { conversationId: existing.conversationId } : {}),
            lastTrigger: existing.lastTrigger,
            deterministicAttempts: existing.deterministicAttempts,
            llmAttempts: existing.llmAttempts,
            status: "resolved",
            ...(existing.decisionId ? { decisionId: existing.decisionId } : {}),
            lastAction: "Merged",
          },
          this.#now(),
        );
      }
    }
  }

  #cancelTimer(targetKey: string): void {
    const existing = this.#timers.get(targetKey);
    if (existing) {
      clearTimeout(existing);
      this.#timers.delete(targetKey);
    }
  }

  #isAnyBreakerOpen(repoRoot: string): boolean {
    return (
      this.#options.isBreakerOpen("global") ||
      this.#options.isBreakerOpen(`repo:${path.resolve(repoRoot)}`)
    );
  }

  async #evaluateAndAct(ctx: HealContext, fromRetryCallback = false): Promise<void> {
    if (this.#closed || !readBoolOption(this.#options.enabled)) return;
    if (this.#evaluating.has(ctx.targetKey)) return;
    this.#evaluating.add(ctx.targetKey);
    try {
      const existing = this.#options.store.getHealState(ctx.targetKey);
      if (existing?.status === "resolved") return;
      if (existing?.status === "escalated" && existing.decisionId) return;

      if (!fromRetryCallback && this.#timers.has(ctx.targetKey)) {
        if (existing?.lastTrigger === ctx.trigger) return;
        this.#cancelTimer(ctx.targetKey);
      }

      const detAttempts = existing?.deterministicAttempts ?? 0;
      const llmAttempts = existing?.llmAttempts ?? 0;
      const breakerOpen = this.#isAnyBreakerOpen(ctx.repoRoot);
      const maxDeterministicAttempts = readNatOption(this.#options.maxDeterministicAttempts, 3);
      const maxLlmAttempts = readNatOption(this.#options.maxLlmAttempts, 1);
      const allowLlmHeal = readBoolOption(this.#options.allowLlmHeal);

      const decision = decideDaemonFactoryHealer({
        trigger: ctx.trigger,
        isHealerJob: ctx.isHealerJob,
        deterministicAttempts: detAttempts,
        maxDeterministicAttempts,
        llmAttempts,
        maxLlmAttempts,
        breakerOpen,
        allowLlmHeal,
      });

      this.#options.emitEvent({
        topic: "factory.healer.action",
        source: "factory.healer",
        ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
        ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
        cwd: ctx.repoRoot,
        payload: {
          targetKey: ctx.targetKey,
          targetKind: ctx.targetKind,
          trigger: ctx.trigger,
          action: decision.action,
          usesLlm: decision.usesLlm,
          deterministicAttempts: detAttempts,
          llmAttempts,
          ...(ctx.errorSummary ? { reason: ctx.errorSummary } : {}),
        },
      });

      const baseState = {
        targetKey: ctx.targetKey,
        targetKind: ctx.targetKind,
        repoRoot: ctx.repoRoot,
        ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
        ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
        lastTrigger: ctx.trigger,
        deterministicAttempts: detAttempts,
        llmAttempts,
        ...(existing?.decisionId ? { decisionId: existing.decisionId } : {}),
        lastAction: decision.action,
        ...(ctx.errorSummary ? { lastError: ctx.errorSummary } : {}),
      };

      switch (decision.action) {
        case "SuppressRecursive":
          this.#options.store.upsertHealState({ ...baseState, status: "suppressed" }, this.#now());
          return;

        case "DeferBreakerOpen":
          this.#options.store.upsertHealState({ ...baseState, status: "deferred" }, this.#now());
          return;

        case "RetryDeterministic": {
          this.#cancelTimer(ctx.targetKey);
          const factor = Math.min(16, 2 ** Math.min(4, detAttempts));
          const delayMs = Math.min(MAX_RETRY_DELAY_MS, Math.max(10, Math.trunc(this.#baseRetryDelayMs * factor)));
          const nextAttemptAt = this.#now() + delayMs;
          this.#options.store.upsertHealState(
            { ...baseState, status: "retrying", nextAttemptAt },
            this.#now(),
          );
          const timer = setTimeout(() => {
            void this.#executeRetryAttempt(ctx, detAttempts, llmAttempts);
          }, delayMs);
          timer.unref();
          this.#timers.set(ctx.targetKey, timer);
          return;
        }

        case "EnqueueLlmHeal": {
          const nextLlmAttempts = llmAttempts + 1;
          const prompt = buildHealPrompt(ctx);
          this.#options.enqueueHealJob({
            kind: "prompt",
            cwd: ctx.repoRoot,
            repoRoot: ctx.repoRoot,
            maxAttempts: 1,
            idempotencyKey: `heal:${ctx.targetKey}:llm:${nextLlmAttempts}`,
            payload: {
              prompt,
              origin: "healer",
              healDepth: 1,
              healTargetKey: ctx.targetKey,
              ...(ctx.conversationId ? { healTargetConversationId: ctx.conversationId } : {}),
              worktree: true,
              autoCommit: true,
              autoMerge: true,
            },
          });
          this.#options.store.upsertHealState(
            {
              ...baseState,
              llmAttempts: nextLlmAttempts,
              status: "llm_queued",
            },
            this.#now(),
          );
          return;
        }

        case "EscalateDecision": {
          const { title, body } = buildEscalationDecision(ctx, detAttempts, llmAttempts);
          const record = await this.#options.raiseDecision({
            cwd: ctx.repoRoot,
            title,
            body,
          });
          if (this.#closed) return;
          this.#options.store.upsertHealState(
            {
              ...baseState,
              status: "escalated",
              decisionId: record.id,
            },
            this.#now(),
          );
          return;
        }
      }
    } finally {
      this.#evaluating.delete(ctx.targetKey);
    }
  }

  async #executeRetryAttempt(ctx: HealContext, expectedDet: number, expectedLlm: number): Promise<void> {
    this.#timers.delete(ctx.targetKey);
    if (this.#closed || !readBoolOption(this.#options.enabled)) return;
    if (this.#inFlight.has(ctx.targetKey)) return;
    this.#inFlight.add(ctx.targetKey);
    try {
      if (this.#isAnyBreakerOpen(ctx.repoRoot)) {
        await this.#evaluateAndAct(ctx, true);
        return;
      }
      const current = this.#options.store.getHealState(ctx.targetKey);
      if (current?.status === "resolved" || (current?.status === "escalated" && current.decisionId)) {
        return;
      }
      const nextDet = (current?.deterministicAttempts ?? expectedDet) + 1;
      const nextLlm = current?.llmAttempts ?? expectedLlm;

      if (ctx.trigger === "DeadLetterTransient" && ctx.jobId) {
        this.#options.store.upsertHealState(
          {
            targetKey: ctx.targetKey,
            targetKind: ctx.targetKind,
            repoRoot: ctx.repoRoot,
            jobId: ctx.jobId,
            ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
            lastTrigger: ctx.trigger,
            deterministicAttempts: nextDet,
            llmAttempts: nextLlm,
            status: "retried",
            lastAction: "RetryDeterministic",
            ...(ctx.errorSummary ? { lastError: ctx.errorSummary } : {}),
          },
          this.#now(),
        );
        this.#options.retryJob(ctx.jobId);
        return;
      }

      this.#options.store.upsertHealState(
        {
          targetKey: ctx.targetKey,
          targetKind: ctx.targetKind,
          repoRoot: ctx.repoRoot,
          ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
          ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
          lastTrigger: ctx.trigger,
          deterministicAttempts: nextDet,
          llmAttempts: nextLlm,
          status: "retrying",
          lastAction: "RetryDeterministic",
          ...(ctx.errorSummary ? { lastError: ctx.errorSummary } : {}),
        },
        this.#now(),
      );

      const autoRebaseAttempted = ctx.trigger === "Diverged";
      const mergeRes = await this.#options.mergeWorktree({
        ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
        ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
        autoRebase: autoRebaseAttempted,
      });
      if (this.#closed) return;

      if (mergeRes.merged) {
        this.#options.store.upsertHealState(
          {
            targetKey: ctx.targetKey,
            targetKind: ctx.targetKind,
            repoRoot: ctx.repoRoot,
            ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
            ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
            lastTrigger: ctx.trigger,
            deterministicAttempts: nextDet,
            llmAttempts: nextLlm,
            status: "resolved",
            lastAction: "Merged",
          },
          this.#now(),
        );
        return;
      }

      if (mergeRes.parked && mergeRes.parkReason) {
        // When Diverged rebase fails/conflicts, immediately transition to Conflicts so the
        // kernel can either run bounded LLM repair or escalate without repeating a failing rebase.
        const nextTrigger =
          autoRebaseAttempted && mergeRes.parkReason === "diverged"
            ? "Conflicts"
            : parkReasonToTrigger(mergeRes.parkReason);
        if (nextTrigger) {
          const conflicts = mergeRes.conflicts?.length ? [...mergeRes.conflicts] : undefined;
          const postMerge = mergeRes.postMergeVerify;
          const nextSummary =
            conflicts?.join(", ") ??
            (postMerge ? `post-merge verify failed: ${postMerge.command}` : mergeRes.parkReason);
          await this.#evaluateAndAct(
            {
              ...ctx,
              trigger: nextTrigger,
              errorSummary: nextSummary,
              ...(conflicts ? { conflicts } : {}),
              ...(postMerge
                ? {
                    verifyCommand: postMerge.command,
                    verifyExitCode: postMerge.exitCode,
                    verifyOutputTail: postMerge.outputTail,
                  }
                : {}),
            },
            true,
          );
        }
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const latest = this.#options.store.getHealState(ctx.targetKey);
      const detCount = latest?.deterministicAttempts ?? expectedDet + 1;
      this.#options.store.upsertHealState(
        {
          targetKey: ctx.targetKey,
          targetKind: ctx.targetKind,
          repoRoot: ctx.repoRoot,
          ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
          ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
          lastTrigger: ctx.trigger,
          deterministicAttempts: detCount,
          llmAttempts: latest?.llmAttempts ?? expectedLlm,
          status: "failed",
          lastAction: "RetryDeterministic",
          lastError: errMsg,
        },
        this.#now(),
      );
      if (!errMsg.includes("No active worktree found")) {
        await this.#evaluateAndAct({ ...ctx, errorSummary: errMsg }, true);
      }
    } finally {
      this.#inFlight.delete(ctx.targetKey);
    }
  }
}
