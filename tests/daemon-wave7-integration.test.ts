import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { runDaemonCli } from "../src/cli/daemon.js";
import {
  DaemonFactoryEngine,
  DaemonFactoryStore,
  DaemonIndexDb,
  FabricDaemonClient,
  FabricDaemonServer,
  resolveDaemonPaths,
  type DaemonFactoryJob,
  type DaemonServerOptions,
} from "../src/daemon.js";
import { DaemonFactoryHealer } from "../src/daemon/factory-healer.js";
import { reconcileRepoManifest } from "../src/daemon/factory-manifest.js";
import type { ResolvedFactoryBreakerPolicy } from "../src/daemon/factory-store.js";
import { readLogTail } from "../src/daemon/log-rotation.js";
import { DAEMON_STATE_SCHEMA_VERSION, type DaemonFactoryEvent } from "../src/daemon/protocol.js";
import { DecisionStore } from "../src/decisions/store.js";
import { renderSystemdUserServiceUnit } from "../src/linux/omarchy.js";
import { MeshStore } from "../src/mesh/store.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "wave7-test@example.com");
  git(repoDir, "config", "user.name", "Wave 7 Test");
  fs.writeFileSync(path.join(repoDir, "shared.txt"), "base\n", "utf8");
  git(repoDir, "add", "shared.txt");
  git(repoDir, "commit", "-m", "init");
}

type Ctx = { messages: Array<{ role?: string; content?: unknown }>; systemPrompt?: string };
type Handler = (ctx: Ctx) => ReturnType<typeof fauxAssistantMessage>;

function lastMessageText(messages: Ctx["messages"]): string {
  const last = messages.at(-1);
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
      .map((b) => b.text)
      .join("");
  }
  return "";
}

function createOfflineModels(handler: Handler) {
  const models = createModels();
  const faux = fauxProvider({
    provider: "offline",
    models: [{ id: "fast", reasoning: true, input: ["text"] }],
    tokensPerSecond: 100_000,
  });
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 120 }, () => handler as never));
  return {
    models,
    listModels: () => [
      {
        provider: "offline",
        id: "fast",
        name: "Offline Fast",
        key: "offline/fast",
        reasoning: true,
        contextWindow: 128_000,
        maxTokens: 8_192,
        input: ["text"],
      },
    ],
    defaultModel: () => ({ provider: "offline", modelId: "fast" }),
  };
}

async function waitFor<T>(
  fn: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 20_000,
  label = "Wave 7 condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

interface Harness {
  root: string;
  agentDir: string;
  runtimeDir: string;
  stateDir: string;
  repoDir: string;
  buildHash?: string;
  server: FabricDaemonServer;
  client: FabricDaemonClient;
}

async function startHarness(
  fixture: ReturnType<typeof createOfflineModels>,
  options: {
    root?: string;
    initRepo?: boolean;
    useDefaultBuildHash?: boolean;
    factoryDecisionSweepIntervalMs?: number;
    factoryAutoGcLogMaxBytes?: number;
    factoryHealerEnabled?: boolean;
    factoryHealerAllowLlm?: boolean;
    factoryHealerMaxDeterministicAttempts?: number;
    factoryHealerMaxLlmAttempts?: number;
    factoryHealerBaseRetryDelayMs?: number;
    factoryMaxConcurrent?: number;
    factoryAutoReloadOnBuildChange?: boolean;
    factoryBuildWatchIntervalMs?: number;
    factoryBuildWatchPaths?: readonly string[];
    factoryReloadDrainTimeoutMs?: number;
    providers?: DaemonServerOptions["providers"];
    onReloadRequested?: (exitCode: number) => void;
  } = {},
): Promise<Harness> {
  const root = options.root ?? makeTempDir("pf-w7-");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "run");
  const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
  const repoDir = path.join(root, "repo");
  const buildHash = options.useDefaultBuildHash ? undefined : `testwave7${path.basename(root).slice(-6)}`;
  fs.mkdirSync(agentDir, { recursive: true });
  if (options.initRepo !== false && !fs.existsSync(path.join(repoDir, ".git"))) {
    initGitRepo(repoDir);
  } else {
    fs.mkdirSync(repoDir, { recursive: true });
  }
  const server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    ...(buildHash ? { buildHash } : {}),
    maxShards: 1,
    idleExitMs: 0,
    inProcessShards: true,
    models: fixture.models,
    listModels: fixture.listModels,
    defaultModel: fixture.defaultModel,
    ...(options.factoryDecisionSweepIntervalMs !== undefined
      ? { factoryDecisionSweepIntervalMs: options.factoryDecisionSweepIntervalMs }
      : {}),
    ...(options.factoryAutoGcLogMaxBytes !== undefined
      ? { factoryAutoGcLogMaxBytes: options.factoryAutoGcLogMaxBytes }
      : {}),
    ...(options.factoryHealerEnabled !== undefined ? { factoryHealerEnabled: options.factoryHealerEnabled } : {}),
    ...(options.factoryHealerAllowLlm !== undefined ? { factoryHealerAllowLlm: options.factoryHealerAllowLlm } : {}),
    ...(options.factoryHealerMaxDeterministicAttempts !== undefined
      ? { factoryHealerMaxDeterministicAttempts: options.factoryHealerMaxDeterministicAttempts }
      : {}),
    ...(options.factoryHealerMaxLlmAttempts !== undefined
      ? { factoryHealerMaxLlmAttempts: options.factoryHealerMaxLlmAttempts }
      : {}),
    ...(options.factoryHealerBaseRetryDelayMs !== undefined
      ? { factoryHealerBaseRetryDelayMs: options.factoryHealerBaseRetryDelayMs }
      : {}),
    ...(options.factoryMaxConcurrent !== undefined ? { factoryMaxConcurrent: options.factoryMaxConcurrent } : {}),
    ...(options.factoryAutoReloadOnBuildChange !== undefined
      ? { factoryAutoReloadOnBuildChange: options.factoryAutoReloadOnBuildChange }
      : {}),
    ...(options.factoryBuildWatchIntervalMs !== undefined
      ? { factoryBuildWatchIntervalMs: options.factoryBuildWatchIntervalMs }
      : {}),
    ...(options.factoryBuildWatchPaths !== undefined
      ? { factoryBuildWatchPaths: options.factoryBuildWatchPaths }
      : {}),
    ...(options.factoryReloadDrainTimeoutMs !== undefined
      ? { factoryReloadDrainTimeoutMs: options.factoryReloadDrainTimeoutMs }
      : {}),
    ...(options.providers ? { providers: options.providers } : {}),
    ...(options.onReloadRequested ? { onReloadRequested: options.onReloadRequested } : {}),
  });
  cleanups.push(() => server.close());
  const client = await FabricDaemonClient.connectExisting({
    agentDir,
    runtimeDir,
    stateDir,
    ...(buildHash ? { buildHash } : {}),
  });
  expect(client).toBeDefined();
  cleanups.push(() => client!.close());
  return { root, agentDir, runtimeDir, stateDir, repoDir, ...(buildHash ? { buildHash } : {}), server, client: client! };
}

async function captureCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write);
  try {
    const code = await runDaemonCli(args);
    return { code, stdout, stderr };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("FabricDaemonServer Wave 7 self-sustaining factory integration", () => {
  it("1. claims ready jobs across non-busy pools with zero starvation behind a busy pool", async () => {
    const root = makeTempDir("pf-w7-fairness-");
    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());

    const baseNow = 1_700_000_000_000;
    for (let i = 0; i < 40; i += 1) {
      store.enqueueJob(
        {
          prompt: `busy-a-${i}`,
          pool: "pool-a",
          priority: 10,
          cwd: root,
        },
        baseNow + i,
      );
    }
    for (let i = 0; i < 4; i += 1) {
      store.enqueueJob(
        {
          prompt: `ready-b-${i}`,
          pool: `pool-b-${i}`,
          priority: 0,
          cwd: root,
        },
        baseNow + 100 + i,
      );
    }

    const claimed = store.claimNextDueJobs(4, baseNow + 200, new Set(["pool-a"]));
    expect(claimed).toHaveLength(4);
    expect(claimed.map((j) => j.pool).sort()).toEqual(["pool-b-0", "pool-b-1", "pool-b-2", "pool-b-3"]);

    // Even when pool-a is idle, per-pool head-of-line fairness claims only 1 job from pool-a.
    const nextClaimed = store.claimNextDueJobs(4, baseNow + 201, new Set());
    expect(nextClaimed).toHaveLength(1);
    expect(nextClaimed[0]?.pool).toBe("pool-a");
  });

  it("2. isolates circuit breakers per repo so tripping repoA does not block repoB", async () => {
    const root = makeTempDir("pf-w7-breaker-");
    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());

    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    const repoAScope = `repo:${path.resolve(repoA)}`;
    const repoBScope = `repo:${path.resolve(repoB)}`;
    const policy: ResolvedFactoryBreakerPolicy = {
      maxConsecutiveFailures: 2,
      maxWindowSpendUsd: 100,
      spendWindowMs: 60_000,
      maxTriggersPerWindow: 20,
      triggerWindowMs: 60_000,
      cooldownMs: 60_000,
    };

    const now = 1_700_000_000_000;
    const first = store.recordTriggerOutcome(repoAScope, "failed", policy, now);
    expect(first.tripped).toBeUndefined();
    expect(first.breaker.state).toBe("closed");

    const second = store.recordTriggerOutcome(repoAScope, "failed", policy, now + 10);
    expect(second.tripped?.scopeKey).toBe(repoAScope);
    expect(second.breaker.state).toBe("open");
    expect(store.isBreakerOpen(repoAScope, now + 20)).toBe(true);
    expect(store.isBreakerOpen(repoBScope, now + 20)).toBe(false);
    expect(store.isBreakerOpen("global", now + 20)).toBe(false);

    const blockedA = store.enqueueTriggeredJob(
      { prompt: "job-a", cwd: repoA, repoRoot: repoA, triggerSource: "schedule:a" },
      { scopeKey: "schedule:a", repoScopeKey: repoAScope, globalPolicy: policy, repoPolicy: policy, scopePolicy: policy },
      now + 30,
    );
    expect(blockedA.enqueued).toBe(false);
    expect(blockedA.job).toBeUndefined();

    const allowedB = store.enqueueTriggeredJob(
      { prompt: "job-b", cwd: repoB, repoRoot: repoB, triggerSource: "schedule:b" },
      { scopeKey: "schedule:b", repoScopeKey: repoBScope, globalPolicy: policy, repoPolicy: policy, scopePolicy: policy },
      now + 30,
    );
    expect(allowedB.enqueued).toBe(true);
    expect(allowedB.job?.cwd).toBe(path.resolve(repoB));
    expect(allowedB.tripped).toEqual([]);
  });

  it("3. sweeps decision deadlines actively without polling and lists open decisions across watched repos", async () => {
    const root = makeTempDir("pf-w7-decisions-");
    const repo1 = path.join(root, "repo-one");
    const repo2 = path.join(root, "repo-two");
    fs.mkdirSync(repo1, { recursive: true });
    fs.mkdirSync(repo2, { recursive: true });

    const fixture = createOfflineModels(() => fauxAssistantMessage("ok"));
    const h = await startHarness(fixture, {
      root,
      initRepo: false,
      factoryDecisionSweepIntervalMs: 50,
    });

    await h.client.factoryReposWatch(repo1);
    await h.client.factoryReposWatch(repo2);

    const store1 = new DecisionStore(
      new MeshStore(path.join(repo1, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "agent-1", name: "agent-1", kind: "main" },
    );
    const store2 = new DecisionStore(
      new MeshStore(path.join(repo2, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "agent-2", name: "agent-2", kind: "main" },
    );

    // Raise an expiring decision, an escalating decision, and open decisions without calling get/list.
    const expiring = await store1.raise({
      kind: "question",
      title: "Expiring gate",
      timeoutMs: 1_000,
      onExpire: "cancel",
    });
    const escalating = await store1.raise({
      kind: "approval",
      title: "Escalating gate",
      holder: "root",
      onExpire: "escalate",
      escalation: { chain: ["root", "user"], hopTimeoutMs: 1_000, onFinal: "cancel" },
    });
    const open1 = await store1.raise({
      kind: "question",
      title: "Repo1 persistent open",
    });
    const open2 = await store2.raise({
      kind: "question",
      title: "Repo2 persistent open",
    });

    const swept = await waitFor(async () => {
      const { events } = await h.client.factoryEventsList({ topic: "factory.decision.*", limit: 50 });
      const expiredEv = events.find((e) => e.topic === "factory.decision.expired" && e.payload.id === expiring.id);
      const escalatedEv = events.find((e) => e.topic === "factory.decision.escalated" && e.payload.id === escalating.id);
      if (expiredEv && escalatedEv) return { expiredEv, escalatedEv };
      return undefined;
    }, 10_000, "active sweeper expired + escalated events");

    expect(swept.expiredEv.payload).toMatchObject({ id: expiring.id, status: "expired", cwd: path.resolve(repo1) });
    expect(swept.escalatedEv.payload).toMatchObject({
      id: escalating.id,
      holder: "user",
      hop: 1,
      cwd: path.resolve(repo1),
    });

    const crossRepo = await h.client.factoryDecisionsList({ allRepos: true, status: "open" });
    const ids = new Set(crossRepo.decisions.map((d) => d.id));
    expect(ids.has(open1.id)).toBe(true);
    expect(ids.has(open2.id)).toBe(true);
    expect(ids.has(expiring.id)).toBe(false);
    expect(crossRepo.decisions.find((d) => d.id === open1.id)?.cwd).toBe(path.resolve(repo1));
    expect(crossRepo.decisions.find((d) => d.id === open2.id)?.cwd).toBe(path.resolve(repo2));
  }, 30_000);

  describe("4. verified self-healer (DaemonFactoryHealer + live FabricDaemonServer)", () => {
    it("4a. recovers from dirty_parent with zero extra LLM calls, persists mergeOutcome='merged', and emits factory.healer.action", async () => {
      let llmCalls = 0;
      const fixture = createOfflineModels((ctx) => {
        llmCalls += 1;
        if (ctx.messages.at(-1)?.role === "toolResult") {
          return fauxAssistantMessage("feature committed");
        }
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `return await pi.write({ path: "healed-feature.txt", content: "from-worktree\\n" });`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      });

      const h = await startHarness(fixture, {
        factoryHealerEnabled: true,
        factoryHealerAllowLlm: false,
        factoryHealerMaxDeterministicAttempts: 3,
        factoryHealerBaseRetryDelayMs: 250,
      });

      // Dirty a tracked file in the parent repo so autoMerge parks with dirty_parent.
      fs.writeFileSync(path.join(h.repoDir, "shared.txt"), "uncommitted-parent-edit\n", "utf8");

      const job = await h.client.factoryEnqueueJob({
        prompt: "implement healed-feature.txt",
        cwd: h.repoDir,
        worktree: true,
        autoCommit: true,
        autoMerge: { strategy: "merge", cleanup: true, parkOnDirtyParent: true },
      });

      const parkedEv = await waitFor(async () => {
        const { events } = await h.client.factoryEventsList({ topic: "factory.worktree.parked", limit: 20 });
        return events.find((e) => e.jobId === job.id && e.payload.parkReason === "dirty_parent");
      }, 15_000, "dirty_parent parked event");

      expect(parkedEv.payload.parkReason).toBe("dirty_parent");
      const callsAtPark = llmCalls;
      expect(callsAtPark).toBe(2);

      // Clean the parent repo so deterministic healer retry merges cleanly.
      git(h.repoDir, "checkout", "--", "shared.txt");

      const mergedEv = await waitFor(async () => {
        const { events } = await h.client.factoryEventsList({ topic: "factory.worktree.merged", limit: 20 });
        return events.find((e) => e.jobId === job.id);
      }, 15_000, "healer deterministic merge event");
      expect(mergedEv.jobId).toBe(job.id);

      const finalJob = await waitFor(async () => {
        const j = await h.client.factoryGetJob(job.id);
        return j?.mergeOutcome === "merged" ? j : undefined;
      }, 10_000, "persisted mergeOutcome='merged'");
      expect(finalJob.mergeOutcome).toBe("merged");
      expect(llmCalls).toBe(callsAtPark);
      expect(fs.readFileSync(path.join(h.repoDir, "healed-feature.txt"), "utf8")).toBe("from-worktree\n");

      const { events: healerEvents } = await h.client.factoryEventsList({ topic: "factory.healer.action", limit: 20 });
      const dirtyRetry = healerEvents.find(
        (e) =>
          e.jobId === job.id &&
          e.payload.trigger === "DirtyParent" &&
          e.payload.action === "RetryDeterministic" &&
          e.payload.usesLlm === false,
      );
      expect(dirtyRetry).toBeDefined();
    }, 45_000);

    it("4b. escalates diverged conflict without spawning an LLM heal job when factoryHealerAllowLlm is false", async () => {
      const root = makeTempDir("pf-w7-healer-div-");
      const repoDir = path.join(root, "repo");
      let mainAdvanced = false;

      const fixture = createOfflineModels((ctx) => {
        if (ctx.messages.at(-1)?.role === "toolResult") {
          if (!mainAdvanced) {
            mainAdvanced = true;
            fs.writeFileSync(path.join(repoDir, "shared.txt"), "main-diverged\n", "utf8");
            git(repoDir, "add", "shared.txt");
            git(repoDir, "commit", "-m", "main conflict commit");
          }
          return fauxAssistantMessage("branch edit committed");
        }
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `return await pi.write({ path: "shared.txt", content: "worktree-diverged\\n" });`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      });

      const h = await startHarness(fixture, {
        root,
        factoryHealerEnabled: true,
        factoryHealerAllowLlm: false,
        factoryHealerMaxDeterministicAttempts: 3,
        factoryHealerBaseRetryDelayMs: 25,
      });

      const job = await h.client.factoryEnqueueJob({
        prompt: "conflicting change",
        cwd: h.repoDir,
        worktree: true,
        autoCommit: true,
        autoMerge: { strategy: "ff-only", autoRebase: false, cleanup: true },
      });

      const healerActions = await waitFor(async () => {
        const { events } = await h.client.factoryEventsList({ topic: "factory.healer.action", limit: 30 });
        const forJob = events.filter((e) => e.jobId === job.id);
        if (forJob.some((e) => e.payload.action === "EscalateDecision")) return forJob;
        return undefined;
      }, 15_000, "diverged conflict escalation action");

      expect(healerActions.some((e) => e.payload.trigger === "Diverged" && e.payload.action === "RetryDeterministic")).toBe(true);
      expect(healerActions.some((e) => e.payload.trigger === "Conflicts" && e.payload.action === "EscalateDecision")).toBe(true);

      const { jobs } = await h.client.factoryListJobs({ limit: 20 });
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.id).toBe(job.id);

      const { decisions } = await h.client.factoryDecisionsList({ cwd: h.repoDir, status: "open" });
      expect(decisions.length).toBeGreaterThanOrEqual(1);
      expect(decisions.some((d) => d.title.includes("Factory auto-heal escalated"))).toBe(true);
    }, 45_000);

    it("4c. handles DeadLetterTransient, DeadLetterCode (escalate vs LLM heal), and suppresses healer recursion", async () => {
      const root = makeTempDir("pf-w7-healer-dl-");
      const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
      cleanups.push(() => store.close());

      const decisionStore = new DecisionStore(
        new MeshStore(path.join(root, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
        { id: "healer", name: "healer", kind: "main" },
      );

      let allowLlmHeal = false;
      const retriedIds: string[] = [];
      const enqueuedHeals: Array<Record<string, unknown>> = [];
      const emittedEvents: Array<{ topic: string; payload: Record<string, unknown> }> = [];

      const healer = new DaemonFactoryHealer({
        store,
        enabled: true,
        allowLlmHeal: () => allowLlmHeal,
        maxDeterministicAttempts: 3,
        maxLlmAttempts: 1,
        baseRetryDelayMs: 10,
        isBreakerOpen: () => false,
        mergeWorktree: async () => ({
          merged: false,
          strategy: "merge",
          branch: "b",
          targetBranch: "main",
          cleanedUp: false,
        }),
        retryJob: (jobId) => {
          retriedIds.push(jobId);
          return store.retryJob(jobId);
        },
        enqueueHealJob: (params) => {
          enqueuedHeals.push(params as unknown as Record<string, unknown>);
          return store.enqueueJob(params);
        },
        raiseDecision: ({ title, body, options }) =>
          decisionStore.raise({
            kind: "question",
            title,
            body,
            ...(options ? { options } : {}),
          }),
        emitEvent: (input) => {
          emittedEvents.push({ topic: input.topic, payload: input.payload ?? {} });
          return undefined;
        },
      });
      cleanups.push(() => healer.close());

      const makeDeadLetterEvent = (job: DaemonFactoryJob, error: string): DaemonFactoryEvent => ({
        seq: 1,
        id: `ev-${job.id}`,
        topic: "factory.job.dead_letter",
        source: "engine",
        jobId: job.id,
        cwd: root,
        payload: { kind: job.kind, error },
        createdAt: Date.now(),
      });

      const toDeadLetter = (jobId: string, error: string): DaemonFactoryJob => {
        store.claimNextDueJobs(10, Date.now() + 1_000);
        store.markJobRunning(jobId, `job:${jobId}`);
        return store.failJob(jobId, error, () => 0, Date.now())!;
      };

      // 1) DeadLetterTransient -> deterministic retry
      const transientJob = toDeadLetter(
        store.enqueueJob({ prompt: "transient fail", cwd: root, maxAttempts: 1 }).id,
        "HTTP 503 temporarily unavailable",
      );
      expect(transientJob.status).toBe("DeadLetter");
      healer.handleEvent(makeDeadLetterEvent(transientJob, "HTTP 503 temporarily unavailable"));
      await waitFor(() => (retriedIds.includes(transientJob.id) ? true : undefined), 5_000, "transient retryJob");
      expect(store.getHealState(`job:${transientJob.id}`)?.status).toBe("retried");
      expect(store.getHealState(`job:${transientJob.id}`)?.deterministicAttempts).toBe(1);
      expect(store.getJob(transientJob.id)?.status).toBe("Queued");

      // 2) DeadLetterCode with allowLlmHeal=false -> EscalateDecision
      const codeEscJob = toDeadLetter(
        store.enqueueJob({ prompt: "code fail escalate", cwd: root, maxAttempts: 1 }).id,
        "TypeError: Cannot read properties of undefined",
      );
      healer.handleEvent(makeDeadLetterEvent(codeEscJob, "TypeError: Cannot read properties of undefined"));
      const escalatedState = await waitFor(
        () => {
          const s = store.getHealState(`job:${codeEscJob.id}`);
          return s?.status === "escalated" ? s : undefined;
        },
        5_000,
        "code dead-letter escalation",
      );
      expect(escalatedState.decisionId).toBeDefined();
      expect(enqueuedHeals).toHaveLength(0);
      const openDecisions = await decisionStore.list({ status: "open" });
      expect(openDecisions.some((d) => d.id === escalatedState.decisionId)).toBe(true);

      // 3) DeadLetterCode with allowLlmHeal=true -> EnqueueLlmHeal (1 bounded job)
      allowLlmHeal = true;
      const codeHealJob = toDeadLetter(
        store.enqueueJob({ prompt: "code fail llm heal", cwd: root, maxAttempts: 1 }).id,
        "ReferenceError: missing symbol",
      );
      healer.handleEvent(makeDeadLetterEvent(codeHealJob, "ReferenceError: missing symbol"));
      const llmState = await waitFor(
        () => {
          const s = store.getHealState(`job:${codeHealJob.id}`);
          return s?.status === "llm_queued" ? s : undefined;
        },
        5_000,
        "bounded LLM heal enqueue",
      );
      expect(llmState.llmAttempts).toBe(1);
      expect(enqueuedHeals).toHaveLength(1);
      expect(enqueuedHeals[0]).toMatchObject({
        idempotencyKey: `heal:job:${codeHealJob.id}:llm:1`,
        maxAttempts: 1,
        payload: expect.objectContaining({ origin: "healer", healDepth: 1 }),
      });

      // 4) origin: "healer" dead-letter -> SuppressRecursive
      const spawnedHealJob = store.listJobs({ limit: 20 }).find((j) => j.idempotencyKey === `heal:job:${codeHealJob.id}:llm:1`)!;
      const deadHealerJob = toDeadLetter(spawnedHealJob.id, "Heal job failed again");
      healer.handleEvent(makeDeadLetterEvent(deadHealerJob, "Heal job failed again"));
      const suppressedState = await waitFor(
        () => {
          const s = store.getHealState(`job:${deadHealerJob.id}`);
          return s?.status === "suppressed" ? s : undefined;
        },
        5_000,
        "SuppressRecursive heal state",
      );
      expect(suppressedState.lastAction).toBe("SuppressRecursive");
      expect(enqueuedHeals).toHaveLength(1);
      expect(retriedIds).toEqual([transientJob.id]);
      expect(emittedEvents.some((e) => e.payload.action === "SuppressRecursive")).toBe(true);
    });
  });

  it("5. runs storage hygiene GC (aged terminal sessions, in-place log rotation, legacy dirs, WAL checkpoint, event)", async () => {
    const root = makeTempDir("pf-w7-gc-");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const repoDir = path.join(root, "repo");
    initGitRepo(repoDir);
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const now = Date.now();
    const agedAt = now - 10 * 86_400_000;
    const indexDb = await DaemonIndexDb.open(path.join(stateDir, "index.sqlite"));
    indexDb.upsert({
      id: "sess-aged-completed",
      shardId: 0,
      durableId: "d-sess-1",
      kind: "session",
      name: "aged-session",
      cwd: repoDir,
      status: "completed",
      fullCodeMode: true,
      turns: 2,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      createdAt: agedAt,
      updatedAt: agedAt,
    });
    indexDb.upsert({
      id: "agent-aged-failed",
      shardId: 0,
      durableId: "d-agent-1",
      kind: "agent",
      name: "aged-agent",
      cwd: repoDir,
      status: "failed",
      fullCodeMode: true,
      turns: 1,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      createdAt: agedAt,
      updatedAt: agedAt,
    });
    indexDb.upsert({
      id: "actor:retained-actor",
      shardId: 0,
      durableId: "d-actor-1",
      kind: "actor",
      name: "retained-actor",
      cwd: repoDir,
      status: "completed",
      fullCodeMode: true,
      turns: 5,
      toolCalls: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      createdAt: agedAt,
      updatedAt: agedAt,
    });
    indexDb.close();

    // Legacy sibling state directory under fabric-daemon/
    const legacyDir = path.join(root, "fabric-daemon", "legacy-v0");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "stale.txt"), "old-state-bytes\n", "utf8");

    // Oversized daemon.log (> 512 bytes)
    const logPath = path.join(runtimeDir, "daemon.log");
    const logLines = Array.from({ length: 24 }, (_, i) => `log-line-${String(i).padStart(2, "0")}: ${"x".repeat(32)}`);
    fs.writeFileSync(logPath, `${logLines.join("\n")}\n`, "utf8");
    const beforeIno = fs.statSync(logPath).ino;

    const fixture = createOfflineModels(() => fauxAssistantMessage("ok"));
    const h = await startHarness(fixture, {
      root,
      factoryAutoGcLogMaxBytes: 512,
    });

    const activeConv = await h.client.createConversation({
      kind: "session",
      name: "active-session",
      cwd: repoDir,
    });

    const gcRes = await h.client.gc({
      pruneTerminalSessions: true,
      checkpointWal: true,
      rotateLog: true,
      pruneLegacyDirs: true,
      olderThanDays: 5,
    });

    expect(gcRes.dryRun).toBe(false);
    expect(gcRes.prunedSessions).toBeGreaterThanOrEqual(1);
    expect(gcRes.prunedConversations).toBeGreaterThanOrEqual(2);
    expect(gcRes.prunedLegacyDirs).toContain(legacyDir);
    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(gcRes.walCheckpointed).toBe(true);
    expect(gcRes.logRotated).toBe(true);

    // Verify in-place rotation preserved inode, created .1 backup, and readLogTail reads both cleanly.
    const backupLog = `${logPath}.1`;
    expect(fs.existsSync(backupLog)).toBe(true);
    expect(fs.statSync(logPath).ino).toBe(beforeIno);
    expect(fs.statSync(logPath).size).toBe(0);
    expect(readLogTail(backupLog, 3)).toBe(logLines.slice(-3).join("\n"));

    fs.appendFileSync(logPath, "fresh-1\nfresh-2\nfresh-3\n", "utf8");
    expect(readLogTail(logPath, 2)).toBe("fresh-2\nfresh-3");

    const { conversations } = await h.client.listConversations({ limit: 50 });
    const convIds = new Set(conversations.map((c) => c.id));
    expect(convIds.has(activeConv.id)).toBe(true);
    expect(convIds.has("actor:retained-actor")).toBe(true);
    expect(convIds.has("sess-aged-completed")).toBe(false);
    expect(convIds.has("agent-aged-failed")).toBe(false);

    const { events } = await h.client.factoryEventsList({ topic: "factory.gc.completed", limit: 10 });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      prunedSessions: gcRes.prunedSessions,
      prunedConversations: gcRes.prunedConversations,
      prunedLegacyDirs: 1,
      walCheckpointed: true,
      logRotated: true,
    });
  }, 30_000);

  describe("6. declarative .pi/factory.json manifests and trusted per-repo codingPipeline defaults", () => {
    it("6a. watches, syncs, drops removed entries, fails closed on invalid JSON or escaping cwd, and unwatches cleanly", async () => {
      const root = makeTempDir("pf-w7-manifest-");
      const fixture = createOfflineModels(() => fauxAssistantMessage("ok"));
      const h = await startHarness(fixture, { root });

      // Manual entries must never be altered by manifest sync/unwatch.
      const manualSched = await h.client.factoryUpsertSchedule({
        id: "manual-sched",
        name: "manual-sched",
        kind: "interval",
        intervalMs: 60_000,
        jobKind: "prompt",
        payload: { prompt: "manual prompt" },
        cwd: h.repoDir,
        enabled: false,
      });
      const manualActor = await h.client.factoryUpsertActor({
        id: "manual-actor",
        name: "manual-actor",
        cwd: h.repoDir,
        definition: { instructions: "MANUAL", topics: ["factory.job.completed"] },
        enabled: false,
      });

      const manifestPath = path.join(h.repoDir, ".pi", "factory.json");
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            version: 1,
            schedules: [
              { id: "sched-a", kind: "interval", intervalMs: 60_000, prompt: "task a", enabled: false },
              { id: "sched-b", kind: "interval", intervalMs: 60_000, prompt: "task b", enabled: false },
            ],
            actors: [
              { id: "actor-a", definition: { instructions: "A", topics: ["factory.job.completed"] }, enabled: false },
              { id: "actor-b", definition: { instructions: "B", topics: ["factory.job.completed"] }, enabled: false },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );

      const watched = await h.client.factoryReposWatch(h.repoDir);
      expect(watched.sync.synced).toBe(true);
      expect(watched.sync.schedulesUpserted).toBe(2);
      expect(watched.sync.actorsUpserted).toBe(2);
      expect((await h.client.factoryListSchedules()).schedules.map((s) => s.name).sort()).toEqual([
        "manual-sched",
        "sched-a",
        "sched-b",
      ]);
      expect((await h.client.factoryListActors()).actors.map((a) => a.name).sort()).toEqual([
        "actor-a",
        "actor-b",
        "manual-actor",
      ]);

      // Re-sync dropping sched-b and actor-b.
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            version: 1,
            schedules: [{ id: "sched-a", kind: "interval", intervalMs: 60_000, prompt: "task a", enabled: false }],
            actors: [{ id: "actor-a", definition: { instructions: "A", topics: ["factory.job.completed"] }, enabled: false }],
          },
          null,
          2,
        ),
        "utf8",
      );
      const resynced = await h.client.factoryReposSync(h.repoDir);
      expect(resynced.results[0]).toMatchObject({
        synced: true,
        schedulesUpserted: 1,
        schedulesRemoved: 1,
        actorsUpserted: 1,
        actorsRemoved: 1,
      });

      // Invalid JSON fails closed and preserves previous entries.
      fs.writeFileSync(manifestPath, "{ invalid json", "utf8");
      const badJsonSync = await h.client.factoryReposSync(h.repoDir);
      expect(badJsonSync.results[0]?.synced).toBe(false);
      expect(badJsonSync.results[0]?.error).toBeTruthy();
      expect((await h.client.factoryReposList()).repos[0]?.lastError).toBeTruthy();
      expect((await h.client.factoryListSchedules()).schedules.map((s) => s.name)).toContain("sched-a");
      expect((await h.client.factoryListActors()).actors.map((a) => a.name)).toContain("actor-a");

      // Escaping cwd ("../../outside") fails closed and preserves previous entries.
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          version: 1,
          schedules: [
            {
              id: "escape-sched",
              kind: "interval",
              intervalMs: 60_000,
              prompt: "escape",
              cwd: "../../outside",
            },
          ],
        }),
        "utf8",
      );
      const escapeSync = await h.client.factoryReposSync(h.repoDir);
      expect(escapeSync.results[0]?.synced).toBe(false);
      expect(escapeSync.results[0]?.error).toMatch(/escapes repository root/);
      expect((await h.client.factoryReposList()).repos[0]?.lastError).toMatch(/escapes repository root/);
      expect((await h.client.factoryListSchedules()).schedules.map((s) => s.name)).toContain("sched-a");
      expect((await h.client.factoryListActors()).actors.map((a) => a.name)).toContain("actor-a");

      // Unwatch cleans manifest entries while preserving manual ones.
      const unwatched = await h.client.factoryReposUnwatch(h.repoDir);
      expect(unwatched.removed).toBe(true);
      expect((await h.client.factoryReposList()).repos).toEqual([]);
      expect((await h.client.factoryListSchedules()).schedules.map((s) => s.id)).toEqual([manualSched.id]);
      expect((await h.client.factoryListActors()).actors.map((a) => a.id)).toEqual([manualActor.id]);
    }, 30_000);

    it("6b. applies trusted per-repo .pi/fabric.json codingPipeline defaults only in watched repos", async () => {
      const root = makeTempDir("pf-w7-cp-");
      const agentDir = path.join(root, "agent");
      const watchedRepo = path.join(root, "watched-repo");
      const unwatchedRepo = path.join(root, "unwatched-repo");
      initGitRepo(watchedRepo);
      initGitRepo(unwatchedRepo);

      // Global default: defaultAutoMerge = false, no verify command.
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "fabric.json"),
        JSON.stringify({ agents: { codingPipeline: { defaultAutoMerge: false } } }),
        "utf8",
      );

      // Same per-repo codingPipeline placed in both repos; only watchedRepo is trusted.
      const repoFabricCfg = JSON.stringify({
        agents: {
          codingPipeline: {
            defaultAutoMerge: true,
            defaultVerifyCommand: "node -e \"const fs=require('fs'); process.exit(fs.existsSync('gate.txt') ? 0 : 1);\"",
          },
        },
      });
      for (const dir of [watchedRepo, unwatchedRepo]) {
        fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
        fs.writeFileSync(path.join(dir, ".pi", "fabric.json"), repoFabricCfg, "utf8");
      }

      const fixture = createOfflineModels((ctx) => {
        if (ctx.messages.at(-1)?.role === "toolResult") {
          return fauxAssistantMessage("coding done");
        }
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `await pi.write({ path: "gate.txt", content: "ok\\n" }); return "wrote";`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      });

      const h = await startHarness(fixture, { root, initRepo: false });
      await h.client.factoryReposWatch(watchedRepo);

      const watchedJob = await h.client.factoryEnqueueJob({
        prompt: "watched coding job",
        cwd: watchedRepo,
        worktree: true,
        autoCommit: true,
        verify: true,
      });
      const unwatchedJob = await h.client.factoryEnqueueJob({
        prompt: "unwatched coding job",
        cwd: unwatchedRepo,
        worktree: true,
        autoCommit: true,
        verify: true,
      });

      const [watchedDone, unwatchedDone] = await Promise.all([
        waitFor(async () => {
          const j = await h.client.factoryGetJob(watchedJob.id);
          return j?.status === "Completed" ? j : undefined;
        }, 20_000, "watched coding job"),
        waitFor(async () => {
          const j = await h.client.factoryGetJob(unwatchedJob.id);
          return j?.status === "Completed" ? j : undefined;
        }, 20_000, "unwatched coding job"),
      ]);

      expect(watchedDone.mergeOutcome).toBe("merged");
      expect((watchedDone.result as { pipeline?: { verify?: { passed?: boolean }; merge?: { merged?: boolean } } })?.pipeline).toMatchObject({
        verify: { passed: true },
        merge: { merged: true },
      });
      expect(fs.existsSync(path.join(watchedRepo, "gate.txt"))).toBe(true);

      // Unwatched repo stayed on global defaults (defaultAutoMerge=false, no repo verify command).
      expect(unwatchedDone.mergeOutcome).toBeUndefined();
      expect((unwatchedDone.result as { pipeline?: { verify?: unknown; merge?: unknown } })?.pipeline?.verify).toBeUndefined();
      expect((unwatchedDone.result as { pipeline?: { verify?: unknown; merge?: unknown } })?.pipeline?.merge).toBeUndefined();
      expect(fs.existsSync(path.join(unwatchedRepo, "gate.txt"))).toBe(false);
    }, 45_000);
  });

  it("7. supports supervised reload (exit code 75), systemd RestartForceExitStatus=75, and Wave 7 CLI subcommands", async () => {
    // 7a. Systemd unit includes RestartForceExitStatus=75
    const unit = renderSystemdUserServiceUnit({
      agentDir: "/tmp/pf-unit-agent",
      runtimeDir: "/tmp/pf-unit-run",
      stateDir: "/tmp/pf-unit-state",
    });
    expect(unit).toContain("RestartForceExitStatus=75");
    expect(unit).toContain("SuccessExitStatus=75");
    expect(unit).toContain("Restart=on-failure");

    // 7b. Direct client.reload() invokes onReloadRequested(75) after graceful shutdown
    const directReloadCodes: number[] = [];
    const directRoot = makeTempDir("pf-w7-reload-direct-");
    const directFixture = createOfflineModels(() => fauxAssistantMessage("ok"));
    const directH = await startHarness(directFixture, {
      root: directRoot,
      onReloadRequested: (code) => directReloadCodes.push(code),
    });
    const directReloadRes = await directH.client.reload();
    expect(directReloadRes).toEqual({ reloading: true, exitCode: 75, drainedJobs: 0 });
    await waitFor(() => (directReloadCodes.length === 1 ? true : undefined), 5_000, "direct onReloadRequested(75)");
    expect(directReloadCodes).toEqual([75]);
    expect(fs.existsSync(path.join(directH.stateDir, "owner.json"))).toBe(false);

    // 7c. Wave 7 CLI subcommands against isolated temp dirs
    const root = makeTempDir("pf-w7-cli-");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    initGitRepo(repoA);
    initGitRepo(repoB);
    fs.mkdirSync(path.join(repoA, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(repoA, ".pi", "factory.json"),
      JSON.stringify({
        version: 1,
        schedules: [{ id: "cli-sched", kind: "interval", intervalMs: 60_000, prompt: "cli task", enabled: false }],
      }),
      "utf8",
    );

    const cliReloadCodes: number[] = [];
    const cliFixture = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("cli merged");
      }
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `return await pi.write({ path: "cli-work.txt", content: "ok\\n" });`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });

    const h = await startHarness(cliFixture, {
      root,
      initRepo: false,
      useDefaultBuildHash: true,
      factoryAutoGcLogMaxBytes: 256,
      onReloadRequested: (code) => cliReloadCodes.push(code),
    });

    const baseFlags = ["--agent-dir", h.agentDir, "--runtime-dir", h.runtimeDir, "--state-dir", h.stateDir];

    // repos watch / list / sync
    const watchA = await captureCli(["repos", "watch", repoA, "--json", ...baseFlags]);
    expect(watchA.code).toBe(0);
    expect(JSON.parse(watchA.stdout)).toMatchObject({
      repo: { repoRoot: path.resolve(repoA), enabled: true },
      sync: { synced: true, schedulesUpserted: 1 },
    });

    const watchB = await captureCli(["repos", "watch", repoB, "--json", ...baseFlags]);
    expect(watchB.code).toBe(0);

    const reposList = await captureCli(["repos", "list", "--json", ...baseFlags]);
    expect(reposList.code).toBe(0);
    expect((JSON.parse(reposList.stdout) as Array<{ repoRoot: string }>).map((r) => r.repoRoot).sort()).toEqual([
      path.resolve(repoA),
      path.resolve(repoB),
    ]);

    const reposSync = await captureCli(["repos", "sync", repoA, "--json", ...baseFlags]);
    expect(reposSync.code).toBe(0);
    expect((JSON.parse(reposSync.stdout) as { results: Array<{ synced: boolean }> }).results[0]?.synced).toBe(true);

    // Enqueue a coding job in repoA and verify `jobs --cwd` displays `[merged]` badge
    const mergedJob = await h.client.factoryEnqueueJob({
      prompt: "create cli-work.txt",
      cwd: repoA,
      worktree: true,
      autoCommit: true,
      autoMerge: { strategy: "merge", cleanup: true },
    });
    await waitFor(async () => {
      const j = await h.client.factoryGetJob(mergedJob.id);
      return j?.status === "Completed" && j.mergeOutcome === "merged" ? j : undefined;
    }, 15_000, "CLI merged coding job");

    const jobsOut = await captureCli(["jobs", "--cwd", repoA, ...baseFlags]);
    expect(jobsOut.code).toBe(0);
    expect(jobsOut.stdout).toContain(mergedJob.id);
    expect(jobsOut.stdout).toContain("[merged]");

    // Cross-repo decisions (`decisions --all` and `widget`)
    const decA = await new DecisionStore(
      new MeshStore(path.join(repoA, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "cli-a", name: "cli-a", kind: "main" },
    ).raise({ kind: "question", title: "CLI Decision A" });
    const decB = await new DecisionStore(
      new MeshStore(path.join(repoB, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "cli-b", name: "cli-b", kind: "main" },
    ).raise({ kind: "question", title: "CLI Decision B" });

    const decisionsOut = await captureCli(["decisions", "--all", "--json", ...baseFlags]);
    expect(decisionsOut.code).toBe(0);
    const listedDecIds = (JSON.parse(decisionsOut.stdout) as Array<{ id: string }>).map((d) => d.id);
    expect(listedDecIds).toContain(decA.id);
    expect(listedDecIds).toContain(decB.id);

    const prevMeshEnv = process.env.PI_FABRIC_MESH_ROOT;
    delete process.env.PI_FABRIC_MESH_ROOT;
    try {
      const widgetOut = await captureCli(["widget", "--json", ...baseFlags]);
      expect(widgetOut.code).toBe(0);
      expect(JSON.parse(widgetOut.stdout)).toMatchObject({
        running: true,
        openDecisions: 2,
      });
    } finally {
      if (prevMeshEnv !== undefined) process.env.PI_FABRIC_MESH_ROOT = prevMeshEnv;
    }

    // `gc --prune-sessions --checkpoint-wal --rotate-log` and `logs --lines`
    const paths = resolveDaemonPaths({ agentDir: h.agentDir, runtimeDir: h.runtimeDir, stateDir: h.stateDir });
    fs.writeFileSync(paths.logPath, `${Array.from({ length: 16 }, (_, i) => `old-log-${i}-${"y".repeat(24)}`).join("\n")}\n`, "utf8");

    const gcOut = await captureCli([
      "gc",
      "--prune-sessions",
      "--checkpoint-wal",
      "--rotate-log",
      "--older-than-days",
      "5",
      "--json",
      ...baseFlags,
    ]);
    expect(gcOut.code).toBe(0);
    expect(JSON.parse(gcOut.stdout)).toMatchObject({
      walCheckpointed: true,
      logRotated: true,
    });
    expect(fs.existsSync(`${paths.logPath}.1`)).toBe(true);

    fs.appendFileSync(paths.logPath, "tail-1\ntail-2\ntail-3\ntail-4\ntail-5\n", "utf8");
    const logsOut = await captureCli(["logs", "--lines", "2", ...baseFlags]);
    expect(logsOut.code).toBe(0);
    expect(logsOut.stdout.trim()).toBe("tail-4\ntail-5");

    // `repos unwatch`
    const unwatchA = await captureCli(["repos", "unwatch", repoA, "--json", ...baseFlags]);
    expect(unwatchA.code).toBe(0);
    expect(JSON.parse(unwatchA.stdout)).toEqual({ removed: true });

    // `reload`
    const reloadOut = await captureCli(["reload", "--json", ...baseFlags]);
    expect(reloadOut.code).toBe(0);
    expect(JSON.parse(reloadOut.stdout)).toEqual({
      reloading: true,
      exitCode: 75,
      drainedJobs: 0,
    });
    await waitFor(() => (cliReloadCodes.length === 1 ? true : undefined), 5_000, "CLI onReloadRequested(75)");
    expect(cliReloadCodes).toEqual([75]);
  }, 45_000);

  it("8. delivers factory.worktree.parked to live watchers before factory.healer.action (non-reentrant)", async () => {
    const root = makeTempDir("pf-w7-watch-order-");
    const repoDir = path.join(root, "repo");
    let mainAdvanced = false;
    const fixture = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        if (!mainAdvanced) {
          mainAdvanced = true;
          fs.writeFileSync(path.join(repoDir, "shared.txt"), "main change\n", "utf8");
          git(repoDir, "add", "shared.txt");
          git(repoDir, "commit", "-m", "main conflict");
        }
        return fauxAssistantMessage("done");
      }
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `return await pi.write({ path: "shared.txt", content: "branch change\\n" });`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });

    const h = await startHarness(fixture, {
      root,
      factoryHealerEnabled: true,
      factoryHealerAllowLlm: false,
      factoryHealerMaxDeterministicAttempts: 1,
      factoryHealerBaseRetryDelayMs: 60_000,
    });

    const watchedEvents: DaemonFactoryEvent[] = [];
    const sub = await h.client.factoryEventsWatch({ topics: ["factory.*"] }, (ev) => {
      watchedEvents.push(ev);
    });
    cleanups.push(() => sub.stop().catch(() => undefined));

    const job = await h.client.factoryEnqueueJob({
      prompt: "conflict job",
      cwd: h.repoDir,
      worktree: true,
      autoCommit: true,
      autoMerge: { strategy: "merge", autoRebase: false, cleanup: true },
    });

    const { parked, healerAction } = await waitFor(() => {
      const p = watchedEvents.find((e) => e.topic === "factory.worktree.parked" && e.jobId === job.id);
      const a = watchedEvents.find((e) => e.topic === "factory.healer.action" && e.jobId === job.id);
      return p && a ? { parked: p, healerAction: a } : undefined;
    }, 15_000, "live watcher parked before healer action");

    expect(parked.payload.parkReason).toBe("conflicts");
    expect(parked.seq).toBeLessThan(healerAction.seq);
    expect(watchedEvents.indexOf(parked)).toBeLessThan(watchedEvents.indexOf(healerAction));
  }, 30_000);

  it("9. isolates watched multi-repo breakers in DaemonFactoryEngine without tripping global or blocking sibling repos", async () => {
    const root = makeTempDir("pf-w7-engine-repo-isolation-");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());
    store.upsertRepo(repoA, { enabled: true });
    store.upsertRepo(repoB, { enabled: true });

    let now = 1_700_000_000_000;
    const runs: Array<{ cwd: string; prompt: unknown }> = [];
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: root,
      maxConcurrent: 2,
      now: () => now,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 2,
        maxWindowSpendUsd: 0,
        spendWindowMs: 60_000,
        maxTriggersPerWindow: 0,
        triggerWindowMs: 60_000,
        cooldownMs: 30_000,
      },
      runPromptJob: async (job) => {
        runs.push({ cwd: job.cwd, prompt: job.payload.prompt });
        if (path.resolve(job.cwd) === path.resolve(repoA)) {
          throw new Error("repoA intentional failure");
        }
        return { result: { ok: true } };
      },
      runActorTurn: async () => ({ result: { ok: true } }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    engine.upsertSchedule({
      name: "sched-a",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "job-a" },
      cwd: repoA,
    });
    engine.upsertSchedule({
      name: "sched-b",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "job-b" },
      cwd: repoB,
    });

    // Two ticks fail repoA twice and succeed repoB twice.
    now += 1_000;
    await engine.stepOnce();
    now += 1_000;
    await engine.stepOnce();

    const repoAScope = `repo:${path.resolve(repoA)}`;
    const repoBScope = `repo:${path.resolve(repoB)}`;
    expect(engine.isBreakerOpen(repoAScope)).toBe(true);
    expect(engine.isBreakerOpen("global")).toBe(false);
    expect(engine.isBreakerOpen(repoBScope)).toBe(false);

    // Next tick skips repoA (repo breaker open) while repoB keeps executing cleanly.
    const runsBeforeThirdTick = runs.length;
    now += 1_000;
    await engine.stepOnce();
    const thirdTickRuns = runs.slice(runsBeforeThirdTick);
    expect(thirdTickRuns).toEqual([{ cwd: path.resolve(repoB), prompt: "job-b" }]);
  });

  it("10. strips spoofed internal healer keys on external job enqueue and schedule upsert while keeping Wave 6 hop seeding", async () => {
    const h = await startHarness(createOfflineModels(() => fauxAssistantMessage("ok")));
    const job = await h.client.factoryEnqueueJob({
      prompt: "external task",
      cwd: h.repoDir,
      payload: {
        prompt: "external task",
        origin: "healer",
        healDepth: 3,
        healTargetKey: "worktree:spoof",
        healTargetConversationId: "conv-spoof",
        triggerSource: "schedule:spoof",
        originActorId: "external-seed",
        hopDepth: 2,
      },
      ...({
        origin: "healer",
        healDepth: 2,
        healTargetKey: "job:spoof",
        triggerSource: "spoof-top",
      } as Record<string, unknown>),
    });
    expect(job.triggerSource).toBeUndefined();
    expect(job.payload.origin).toBeUndefined();
    expect(job.payload.healDepth).toBeUndefined();
    expect(job.payload.healTargetKey).toBeUndefined();
    expect(job.payload.healTargetConversationId).toBeUndefined();
    expect(job.payload.triggerSource).toBeUndefined();
    expect(job.payload.originActorId).toBe("external-seed");
    expect(job.payload.hopDepth).toBe(2);

    const schedule = await h.client.factoryUpsertSchedule({
      name: "ext-sched",
      kind: "interval",
      intervalMs: 60_000,
      enabled: false,
      cwd: h.repoDir,
      payload: {
        prompt: "sched task",
        origin: "healer",
        healDepth: 1,
        healTargetKey: "job:spoof",
        healTargetConversationId: "conv-spoof",
        triggerSource: "spoof",
      },
    });
    expect(schedule.payload.origin).toBeUndefined();
    expect(schedule.payload.healDepth).toBeUndefined();
    expect(schedule.payload.healTargetKey).toBeUndefined();
    expect(schedule.payload.healTargetConversationId).toBeUndefined();
    expect(schedule.payload.triggerSource).toBeUndefined();
  });

  it("11. fails closed on escaping or dangling manifest symlinks while still removing entries when manifest is absent", async () => {
    const root = makeTempDir("pf-w7-manifest-symlink-");
    const repoDir = path.join(root, "repo");
    const outsideDir = path.join(root, "outside");
    initGitRepo(repoDir);
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });

    const manifestPath = path.join(repoDir, ".pi", "factory.json");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        schedules: [{ id: "keep-me", kind: "interval", intervalMs: 60_000, prompt: "keep", enabled: false }],
      }),
      "utf8",
    );

    const h = await startHarness(createOfflineModels(() => fauxAssistantMessage("ok")), {
      root: path.join(root, "daemon"),
      initRepo: false,
    });

    const watched = await h.client.factoryReposWatch(repoDir);
    expect(watched.sync.synced).toBe(true);
    expect(watched.sync.schedulesUpserted).toBe(1);
    expect((await h.client.factoryListSchedules()).schedules.some((s) => s.name === "keep-me")).toBe(true);

    // Dangling symlink for schedule cwd pointing outside repoRoot fails closed.
    fs.symlinkSync(path.join(outsideDir, "missing-subdir"), path.join(repoDir, "dangling-escape"));
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        schedules: [
          { id: "keep-me", kind: "interval", intervalMs: 60_000, prompt: "keep", cwd: "dangling-escape", enabled: false },
        ],
      }),
      "utf8",
    );
    const cwdEscapeRes = await h.client.factoryReposSync(repoDir);
    expect(cwdEscapeRes.results[0]?.synced).toBe(false);
    expect(cwdEscapeRes.results[0]?.error).toMatch(/outside repository root/i);
    expect((await h.client.factoryListSchedules()).schedules.some((s) => s.name === "keep-me")).toBe(true);

    // Dangling symlink for actor meshRoot pointing outside repoRoot also fails closed.
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        actors: [
          {
            id: "escape-actor",
            meshRoot: "dangling-escape",
            enabled: false,
            definition: { instructions: "stay inside" },
          },
        ],
      }),
      "utf8",
    );
    const meshEscapeRes = await h.client.factoryReposSync(repoDir);
    expect(meshEscapeRes.results[0]?.synced).toBe(false);
    expect(meshEscapeRes.results[0]?.error).toMatch(/outside repository root/i);
    expect((await h.client.factoryListSchedules()).schedules.some((s) => s.name === "keep-me")).toBe(true);

    // Symlinked .pi/factory.json escaping repoRoot (dangling outside target) fails closed without wiping schedules.
    fs.unlinkSync(manifestPath);
    fs.symlinkSync(path.join(outsideDir, "nonexistent-manifest.json"), manifestPath);
    const manifestEscapeRes = await h.client.factoryReposSync(repoDir);
    expect(manifestEscapeRes.results[0]?.synced).toBe(false);
    expect(manifestEscapeRes.results[0]?.error).toMatch(/outside repository root/i);
    expect((await h.client.factoryListSchedules()).schedules.some((s) => s.name === "keep-me")).toBe(true);

    // Genuine absence removes manifest-owned schedules and clears lastError.
    fs.unlinkSync(manifestPath);
    const absentRes = await h.client.factoryReposSync(repoDir);
    expect(absentRes.results[0]?.synced).toBe(true);
    expect(absentRes.results[0]?.schedulesRemoved).toBe(1);
    expect((await h.client.factoryListSchedules()).schedules.some((s) => s.name === "keep-me")).toBe(false);
    const repoRow = (await h.client.factoryReposList()).repos.find((r) => r.repoRoot === path.resolve(repoDir));
    expect(repoRow?.lastError).toBeUndefined();
  });

  it("12. attributes subdirectory cwds to their watched repo breaker without blocking sibling repos", async () => {
    const root = makeTempDir("pf-w7-subdir-breaker-");
    const repoA = path.join(root, "repo-a");
    const subA = path.join(repoA, "packages", "service");
    const repoB = path.join(root, "repo-b");
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());
    store.upsertRepo(repoA, { enabled: true });
    store.upsertRepo(repoB, { enabled: true });

    let now = 1_700_000_000_000;
    const runs: Array<{ cwd: string; prompt: unknown }> = [];
    const engine = new DaemonFactoryEngine({
      store,
      stateDir: root,
      maxConcurrent: 2,
      now: () => now,
      disableTimers: true,
      breakerPolicy: {
        maxConsecutiveFailures: 2,
        maxWindowSpendUsd: 0,
        spendWindowMs: 60_000,
        maxTriggersPerWindow: 0,
        triggerWindowMs: 60_000,
        cooldownMs: 30_000,
      },
      runPromptJob: async (job) => {
        runs.push({ cwd: job.cwd, prompt: job.payload.prompt });
        if (path.resolve(job.cwd) === path.resolve(subA)) {
          throw new Error("subA failure");
        }
        return { result: { ok: true } };
      },
      runActorTurn: async () => ({ result: { ok: true } }),
    });
    engine.start();
    cleanups.push(() => engine.stop());

    engine.upsertSchedule({
      name: "sched-sub-a",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "sub-a-job" },
      cwd: subA,
    });
    engine.upsertSchedule({
      name: "sched-b",
      kind: "interval",
      intervalMs: 1_000,
      maxAttempts: 1,
      payload: { prompt: "b-job" },
      cwd: repoB,
    });

    now += 1_000;
    await engine.stepOnce();
    now += 1_000;
    await engine.stepOnce();

    expect(engine.isBreakerOpen(`repo:${path.resolve(repoA)}`)).toBe(true);
    expect(engine.isBreakerOpen(`repo:${path.resolve(repoB)}`)).toBe(false);
    expect(engine.isBreakerOpen("global")).toBe(false);

    const before = runs.length;
    now += 1_000;
    await engine.stepOnce();
    expect(runs.slice(before)).toEqual([{ cwd: path.resolve(repoB), prompt: "b-job" }]);
  });

  it("13. defers build-change auto-reload while busy and drains in-flight jobs on reload without claiming new work", async () => {
    // 13a. Auto-reload triggered by build marker mtime change waits until active job settles.
    const rootA = makeTempDir("pf-w7-build-watch-");
    const markerFile = path.join(rootA, "build-marker.js");
    fs.writeFileSync(markerFile, "v1\n", "utf8");
    const autoReloadCodes: number[] = [];

    let markJobAStarted!: () => void;
    const jobAStarted = new Promise<void>((resolve) => {
      markJobAStarted = resolve;
    });
    let releaseJobA!: () => void;
    const jobAGate = new Promise<void>((resolve) => {
      releaseJobA = resolve;
    });

    const fixtureA = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("auto-reload-done");
      }
      return fauxAssistantMessage(
        [fauxToolCall("fabric_exec", { code: `return await gate.wait({});` })],
        { stopReason: "toolUse" },
      );
    });

    const hA = await startHarness(fixtureA, {
      root: rootA,
      factoryAutoReloadOnBuildChange: true,
      factoryBuildWatchIntervalMs: 60,
      factoryBuildWatchPaths: [markerFile],
      providers: {
        gate: {
          actions: {
            wait: async () => {
              markJobAStarted();
              await jobAGate;
              return "ok";
            },
          },
        },
      },
      onReloadRequested: (code) => autoReloadCodes.push(code),
    });

    await hA.client.factoryEnqueueJob({ prompt: "busy during build watch", cwd: hA.repoDir });
    await jobAStarted;

    const updatedTime = new Date(Date.now() + 2_000);
    fs.writeFileSync(markerFile, "v2\n", "utf8");
    fs.utimesSync(markerFile, updatedTime, updatedTime);
    await new Promise((r) => setTimeout(r, 250));
    expect(autoReloadCodes).toEqual([]);

    releaseJobA();
    await waitFor(() => (autoReloadCodes.length === 1 ? true : undefined), 5_000, "build-change reload(75)");
    expect(autoReloadCodes).toEqual([75]);

    // 13b. requestReload() while a job is active waits for active job to drain and pauses claiming queued jobs.
    const rootB = makeTempDir("pf-w7-reload-drain-");
    const reloadBCodes: number[] = [];
    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    let releaseSlowTurn!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowTurn = resolve;
    });
    const seenLabels: string[] = [];

    const fixtureB = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("drained-done");
      }
      const prompt = lastMessageText(ctx.messages);
      const label = prompt.includes("SECOND") ? "second" : "first";
      return fauxAssistantMessage(
        [fauxToolCall("fabric_exec", { code: `return await gate.wait({ label: ${JSON.stringify(label)} });` })],
        { stopReason: "toolUse" },
      );
    });

    const hB = await startHarness(fixtureB, {
      root: rootB,
      factoryMaxConcurrent: 1,
      factoryReloadDrainTimeoutMs: 5_000,
      providers: {
        gate: {
          actions: {
            wait: async (args) => {
              const label = String(args.label ?? "");
              seenLabels.push(label);
              if (label === "first") {
                markSlowStarted();
                await slowGate;
              }
              return "released";
            },
          },
        },
      },
      onReloadRequested: (code) => reloadBCodes.push(code),
    });

    const firstJob = await hB.client.factoryEnqueueJob({ prompt: "FIRST active job", cwd: hB.repoDir });
    await slowStarted;
    const secondJob = await hB.client.factoryEnqueueJob({ prompt: "SECOND queued job", cwd: hB.repoDir });

    const reloadRes = await hB.client.reload();
    expect(reloadRes).toMatchObject({ reloading: true, exitCode: 75 });
    expect(reloadRes.drainedJobs).toBeGreaterThanOrEqual(1);

    await new Promise((r) => setTimeout(r, 180));
    expect(reloadBCodes).toEqual([]);
    expect(seenLabels).toEqual(["first"]);

    releaseSlowTurn();
    await waitFor(() => (reloadBCodes.length === 1 ? true : undefined), 5_000, "drained reload(75)");
    expect(reloadBCodes).toEqual([75]);
    expect(seenLabels).toEqual(["first"]);

    const persistedStore = await DaemonFactoryStore.open(path.join(hB.stateDir, "factory.sqlite"));
    cleanups.push(() => persistedStore.close());
    expect(persistedStore.getJob(firstJob.id)?.status).toBe("Completed");
    expect(persistedStore.getJob(secondJob.id)?.status).toBe("Queued");
  }, 30_000);

  it("14. records failed heal state on raiseDecision rejection and threads parked branch baseRef + cleanup on LLM heal", async () => {
    // 14a. raiseDecision rejection is caught safely and persisted as failed without unhandledRejection.
    const rootA = makeTempDir("pf-w7-healer-reject-");
    const storeA = await DaemonFactoryStore.open(path.join(rootA, "factory.sqlite"));
    cleanups.push(() => storeA.close());

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => {
      process.off("unhandledRejection", onUnhandled);
    });

    const healerA = new DaemonFactoryHealer({
      store: storeA,
      enabled: true,
      allowLlmHeal: false,
      maxDeterministicAttempts: 1,
      maxLlmAttempts: 1,
      baseRetryDelayMs: 10,
      isBreakerOpen: () => false,
      mergeWorktree: async () => ({
        merged: false,
        strategy: "merge",
        branch: "b",
        targetBranch: "main",
        cleanedUp: false,
      }),
      retryJob: (jobId) => storeA.retryJob(jobId),
      enqueueHealJob: (params) => storeA.enqueueJob(params),
      raiseDecision: async () => {
        throw new Error("decision store disk full");
      },
      emitEvent: () => undefined,
    });
    cleanups.push(() => healerA.close());

    const failJob = storeA.enqueueJob({ prompt: "boom", cwd: rootA, maxAttempts: 1 });
    storeA.claimNextDueJobs(10, Date.now() + 1_000);
    storeA.markJobRunning(failJob.id, `job:${failJob.id}`);
    storeA.failJob(failJob.id, "SyntaxError: bad token", () => 0, Date.now());

    healerA.handleEvent({
      seq: 1,
      id: "ev-reject",
      topic: "factory.job.dead_letter",
      source: "engine",
      jobId: failJob.id,
      cwd: rootA,
      payload: { kind: failJob.kind, error: "SyntaxError: bad token" },
      createdAt: Date.now(),
    });

    const failedState = await waitFor(
      () => {
        const s = storeA.getHealState(`job:${failJob.id}`);
        return s?.status === "failed" ? s : undefined;
      },
      5_000,
      "failed heal state after raiseDecision rejection",
    );
    expect(failedState.lastError).toContain("decision store disk full");
    expect(unhandled).toEqual([]);

    // 14b. EnqueueLlmHeal uses parked branch as baseRef and settles healTargetKey + superseded worktree on heal merge.
    const rootB = makeTempDir("pf-w7-healer-llm-branch-");
    const storeB = await DaemonFactoryStore.open(path.join(rootB, "factory.sqlite"));
    cleanups.push(() => storeB.close());
    const enqueuedPayloads: Array<Record<string, unknown>> = [];
    const cleanedConvs: string[] = [];
    let parkedBranch: string | undefined = "fabric/job-parked-1";

    const healerB = new DaemonFactoryHealer({
      store: storeB,
      enabled: true,
      allowLlmHeal: true,
      maxDeterministicAttempts: 1,
      maxLlmAttempts: 1,
      baseRetryDelayMs: 10,
      isBreakerOpen: () => false,
      mergeWorktree: async () => ({
        merged: false,
        parked: true,
        parkReason: "conflicts",
        conflicts: ["shared.txt"],
        strategy: "merge",
        branch: "fabric/job-parked-1",
        targetBranch: "main",
        cleanedUp: false,
      }),
      retryJob: (jobId) => storeB.retryJob(jobId),
      enqueueHealJob: (params) => {
        enqueuedPayloads.push((params.payload ?? {}) as Record<string, unknown>);
        return storeB.enqueueJob(params);
      },
      raiseDecision: async () => {
        throw new Error("should not escalate yet");
      },
      resolveWorktreeBranch: (convId) => (convId === "job:orig-1" ? parkedBranch : undefined),
      cleanupSupersededWorktree: async (convId) => {
        cleanedConvs.push(convId);
        if (convId === "job:orig-1") parkedBranch = undefined;
      },
      emitEvent: () => undefined,
    });
    cleanups.push(() => healerB.close());

    healerB.handleEvent({
      seq: 1,
      id: "ev-parked",
      topic: "factory.worktree.parked",
      source: "server",
      jobId: "orig-1",
      conversationId: "job:orig-1",
      cwd: rootB,
      payload: { parkReason: "conflicts", conflicts: ["shared.txt"] },
      createdAt: Date.now(),
    });

    const llmQueued = await waitFor(
      () => {
        const s = storeB.getHealState("worktree:job:orig-1");
        return s?.status === "llm_queued" ? s : undefined;
      },
      5_000,
      "llm_queued state with baseRef",
    );
    expect(llmQueued.llmAttempts).toBe(1);
    expect(enqueuedPayloads[0]).toMatchObject({
      origin: "healer",
      healDepth: 1,
      healTargetKey: "worktree:job:orig-1",
      healTargetConversationId: "job:orig-1",
      baseRef: "refs/heads/fabric/job-parked-1",
    });

    const healJob = storeB.listJobs({ limit: 5 }).find((j) => j.idempotencyKey === "heal:worktree:job:orig-1:llm:1")!;
    storeB.claimNextDueJobs(10, Date.now() + 1_000);
    storeB.markJobRunning(healJob.id, `job:${healJob.id}`);
    storeB.setJobMergeOutcome(healJob.id, "merged");
    storeB.completeJob(healJob.id, { healed: true }, `job:${healJob.id}`, Date.now());

    healerB.handleEvent({
      seq: 2,
      id: "ev-heal-merged",
      topic: "factory.worktree.merged",
      source: "server",
      jobId: healJob.id,
      conversationId: `job:${healJob.id}`,
      cwd: rootB,
      payload: { branch: "heal-branch", targetBranch: "main" },
      createdAt: Date.now(),
    });

    await waitFor(
      () => (storeB.getHealState("worktree:job:orig-1")?.status === "resolved" ? true : undefined),
      5_000,
      "healTargetKey resolved",
    );
    expect(storeB.getHealState("worktree:job:orig-1")?.lastAction).toBe("Merged");
    expect(cleanedConvs).toEqual(["job:orig-1"]);
  });

  it("15. readLogTail preserves tail bytes when a single line exceeds maxBytes", () => {
    const root = makeTempDir("pf-w7-log-single-line-");
    const logWithNewline = path.join(root, "single-nl.log");
    fs.writeFileSync(logWithNewline, `${"x".repeat(400)}\n`, "utf8");
    expect(readLogTail(logWithNewline, 5, 64)).toBe("x".repeat(63));

    const logWithoutNewline = path.join(root, "single-raw.log");
    fs.writeFileSync(logWithoutNewline, "y".repeat(400), "utf8");
    expect(readLogTail(logWithoutNewline, 5, 64)).toBe("y".repeat(64));
  });

  it("16. escalates parent target when LLM heal job dead-letters, parks, or finishes unmerged", async () => {
    const root = makeTempDir("pf-w7-llm-heal-fail-");
    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());

    const decisionStore = new DecisionStore(
      new MeshStore(path.join(root, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "healer", name: "healer", kind: "main" },
    );

    const healer = new DaemonFactoryHealer({
      store,
      enabled: true,
      allowLlmHeal: true,
      maxDeterministicAttempts: 1,
      maxLlmAttempts: 1,
      baseRetryDelayMs: 10,
      isBreakerOpen: () => false,
      mergeWorktree: async () => ({
        merged: false,
        strategy: "merge",
        branch: "b",
        targetBranch: "main",
        cleanedUp: false,
      }),
      retryJob: (jobId) => store.retryJob(jobId),
      enqueueHealJob: (params) => store.enqueueJob(params),
      raiseDecision: ({ title, body, options }) =>
        decisionStore.raise({
          kind: "question",
          title,
          body,
          ...(options ? { options } : {}),
        }),
      emitEvent: () => undefined,
    });
    cleanups.push(() => healer.close());

    const queueConflictAndGetChild = async (origId: string): Promise<DaemonFactoryJob> => {
      healer.handleEvent({
        seq: 1,
        id: `ev-park-${origId}`,
        topic: "factory.worktree.parked",
        source: "server",
        jobId: origId,
        conversationId: `job:${origId}`,
        cwd: root,
        payload: { parkReason: "conflicts", conflicts: ["shared.txt"] },
        createdAt: Date.now(),
      });
      await waitFor(
        () => (store.getHealState(`worktree:job:${origId}`)?.status === "llm_queued" ? true : undefined),
        5_000,
        `worktree:job:${origId} llm_queued`,
      );
      return store
        .listJobs({ limit: 20 })
        .find((j) => j.idempotencyKey === `heal:worktree:job:${origId}:llm:1`)!;
    };

    // Case A: child LLM heal job dead-letters.
    const childA = await queueConflictAndGetChild("orig-a");
    store.claimNextDueJobs(10, Date.now() + 1_000);
    store.markJobRunning(childA.id, `job:${childA.id}`);
    store.failJob(childA.id, "SyntaxError: bad patch", () => 0, Date.now());
    healer.handleEvent({
      seq: 2,
      id: "ev-child-a-dl",
      topic: "factory.job.dead_letter",
      source: "engine",
      jobId: childA.id,
      conversationId: `job:${childA.id}`,
      cwd: root,
      payload: { kind: childA.kind, error: "SyntaxError: bad patch" },
      createdAt: Date.now(),
    });
    const escalatedA = await waitFor(
      () => {
        const s = store.getHealState("worktree:job:orig-a");
        return s?.status === "escalated" ? s : undefined;
      },
      5_000,
      "parent A escalated after child dead-letter",
    );
    expect(store.getHealState(`job:${childA.id}`)?.status).toBe("suppressed");
    expect(escalatedA.decisionId).toBeTruthy();

    // Case B: child LLM heal worktree itself parks with conflicts.
    const childB = await queueConflictAndGetChild("orig-b");
    store.claimNextDueJobs(10, Date.now() + 1_000);
    store.markJobRunning(childB.id, `job:${childB.id}`);
    healer.handleEvent({
      seq: 3,
      id: "ev-child-b-parked",
      topic: "factory.worktree.parked",
      source: "server",
      jobId: childB.id,
      conversationId: `job:${childB.id}`,
      cwd: root,
      payload: { parkReason: "conflicts", conflicts: ["shared.txt"] },
      createdAt: Date.now(),
    });
    const escalatedB = await waitFor(
      () => {
        const s = store.getHealState("worktree:job:orig-b");
        return s?.status === "escalated" ? s : undefined;
      },
      5_000,
      "parent B escalated after child parked",
    );
    expect(store.getHealState(`worktree:job:${childB.id}`)?.status).toBe("suppressed");
    expect(escalatedB.decisionId).toBeTruthy();

    // Case C: child LLM heal job completes without merging.
    const childC = await queueConflictAndGetChild("orig-c");
    store.claimNextDueJobs(10, Date.now() + 1_000);
    store.markJobRunning(childC.id, `job:${childC.id}`);
    store.completeJob(childC.id, { healed: false }, `job:${childC.id}`, Date.now());
    healer.handleEvent({
      seq: 4,
      id: "ev-child-c-completed",
      topic: "factory.job.completed",
      source: "engine",
      jobId: childC.id,
      conversationId: `job:${childC.id}`,
      cwd: root,
      payload: { kind: childC.kind },
      createdAt: Date.now(),
    });
    const escalatedC = await waitFor(
      () => {
        const s = store.getHealState("worktree:job:orig-c");
        return s?.status === "escalated" ? s : undefined;
      },
      5_000,
      "parent C escalated after child completed unmerged",
    );
    expect(escalatedC.decisionId).toBeTruthy();
    expect(new Set([escalatedA.decisionId, escalatedB.decisionId, escalatedC.decisionId]).size).toBe(3);
  });

  it("17. fails closed on manifest actor name collisions and explicit conflicting actor ID upserts", async () => {
    const root = makeTempDir("pf-w7-manifest-actor-collision-");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    const manifestPath = path.join(repoDir, ".pi", "factory.json");

    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());

    const baseSchedule = {
      slug: "keep-sched",
      kind: "interval",
      intervalMs: 60_000,
      jobKind: "prompt",
      prompt: "keep me",
    };

    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ version: 1, schedules: [baseSchedule] }, null, 2),
      "utf8",
    );
    const initialSync = reconcileRepoManifest(store, repoDir);
    expect(initialSync.synced).toBe(true);
    expect(store.listSchedules()).toHaveLength(1);
    const schedId = store.listSchedules()[0]!.id;

    const manualActor = store.upsertActor({
      name: "reviewer",
      cwd: repoDir,
      definition: {
        instructions: "manual instructions",
        topics: ["factory.job.completed"],
      },
    });

    // Manifest attempting to define an actor with the same (cwd, name) must fail closed without touching schedules or manual actor.
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          version: 1,
          schedules: [baseSchedule],
          actors: [
            {
              slug: "rev",
              name: "reviewer",
              definition: {
                instructions: "manifest override attempt",
                topics: ["factory.job.completed"],
              },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    const collisionSync = reconcileRepoManifest(store, repoDir);
    expect(collisionSync.synced).toBe(false);
    expect(collisionSync.error).toMatch(/conflicts with existing non-manifest actor/i);
    expect(store.getActor(manualActor.id)?.definition.instructions).toBe("manual instructions");
    expect(store.getSchedule(schedId)).toBeDefined();

    // Two distinct manifest slugs claiming the same (cwd, name) must fail closed.
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          version: 1,
          schedules: [baseSchedule],
          actors: [
            { slug: "a1", name: "dup-actor", definition: { instructions: "first", topics: ["*"] } },
            { slug: "a2", name: "dup-actor", definition: { instructions: "second", topics: ["*"] } },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    const dupSync = reconcileRepoManifest(store, repoDir);
    expect(dupSync.synced).toBe(false);
    expect(dupSync.error).toMatch(/Duplicate manifest actor/i);
    expect(store.getSchedule(schedId)).toBeDefined();

    // Direct explicit-ID upsert colliding on (cwd, name) throws instead of hijacking the manual actor.
    expect(() =>
      store.upsertActor({
        id: "explicit-conflict-id",
        name: "reviewer",
        cwd: repoDir,
        definition: { instructions: "hijack", topics: ["*"] },
      }),
    ).toThrow(/already exists with id/i);

    // Two valid manifest actors can swap names cleanly across reconciles.
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          version: 1,
          schedules: [baseSchedule],
          actors: [
            { slug: "a1", name: "alpha", definition: { instructions: "one", topics: ["*"] } },
            { slug: "a2", name: "beta", definition: { instructions: "two", topics: ["*"] } },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    expect(reconcileRepoManifest(store, repoDir).synced).toBe(true);
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          version: 1,
          schedules: [baseSchedule],
          actors: [
            { slug: "a1", name: "beta", definition: { instructions: "one", topics: ["*"] } },
            { slug: "a2", name: "alpha", definition: { instructions: "two", topics: ["*"] } },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    const swapSync = reconcileRepoManifest(store, repoDir);
    expect(swapSync.synced).toBe(true);
    expect(swapSync.actorsUpserted).toBe(2);
    expect(swapSync.actorsRemoved).toBe(0);
    expect(store.getActor("beta", repoDir)?.definition.instructions).toBe("one");
    expect(store.getActor("alpha", repoDir)?.definition.instructions).toBe("two");
  });

  it("18. supersedes stale DeadLetterTransient timers, guards close()/merged races, and fails closed on incomplete merges", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => {
      process.off("unhandledRejection", onUnhandled);
    });

    // 18a. Stale DeadLetterTransient timer resolves cleanly if job was retried before timer fired.
    const rootA = makeTempDir("pf-w7-healer-stale-dl-");
    const storeA = await DaemonFactoryStore.open(path.join(rootA, "factory.sqlite"));
    cleanups.push(() => storeA.close());

    const retriedIds: string[] = [];
    let escalatedCount = 0;
    const healerA = new DaemonFactoryHealer({
      store: storeA,
      enabled: true,
      allowLlmHeal: false,
      maxDeterministicAttempts: 2,
      maxLlmAttempts: 1,
      baseRetryDelayMs: 150,
      isBreakerOpen: () => false,
      mergeWorktree: async () => ({
        merged: false,
        strategy: "merge",
        branch: "b",
        targetBranch: "main",
        cleanedUp: false,
      }),
      retryJob: (jobId) => {
        retriedIds.push(jobId);
        return storeA.retryJob(jobId);
      },
      enqueueHealJob: (params) => storeA.enqueueJob(params),
      raiseDecision: async () => {
        escalatedCount += 1;
        throw new Error("should not escalate");
      },
      emitEvent: () => undefined,
    });
    cleanups.push(() => healerA.close());

    const jobA = storeA.enqueueJob({ prompt: "flaky network call", cwd: rootA, maxAttempts: 1 });
    storeA.claimNextDueJobs(10, Date.now() + 1_000);
    storeA.markJobRunning(jobA.id, `job:${jobA.id}`);
    storeA.failJob(jobA.id, "HTTP 503 temporarily unavailable", () => 0, Date.now());

    healerA.handleEvent({
      seq: 1,
      id: "ev-dl-transient",
      topic: "factory.job.dead_letter",
      source: "engine",
      jobId: jobA.id,
      cwd: rootA,
      payload: { kind: jobA.kind, error: "HTTP 503 temporarily unavailable" },
      createdAt: Date.now(),
    });

    await waitFor(
      () => (storeA.getHealState(`job:${jobA.id}`)?.status === "retrying" ? true : undefined),
      5_000,
      "transient heal retrying",
    );
    expect(storeA.retryJob(jobA.id)?.status).toBe("Queued");

    const supersededState = await waitFor(
      () => {
        const s = storeA.getHealState(`job:${jobA.id}`);
        return s?.status === "superseded" ? s : undefined;
      },
      5_000,
      "stale transient timer superseded",
    );
    expect(retriedIds).toEqual([]);
    expect(escalatedCount).toBe(0);
    expect(supersededState.deterministicAttempts).toBe(0);
    expect(supersededState.lastAction).toBe("AlreadyQueued");

    // Because manual retry superseded instead of resolving, a subsequent DeadLetter is still healed.
    storeA.claimNextDueJobs(10, Date.now() + 1_000);
    storeA.markJobRunning(jobA.id, `job:${jobA.id}:2`);
    storeA.failJob(jobA.id, "HTTP 503 temporarily unavailable", () => 0, Date.now());
    healerA.handleEvent({
      seq: 2,
      id: "ev-dl-transient-2",
      topic: "factory.job.dead_letter",
      source: "engine",
      jobId: jobA.id,
      cwd: rootA,
      payload: { kind: jobA.kind, error: "HTTP 503 temporarily unavailable" },
      createdAt: Date.now(),
    });
    await waitFor(
      () => (retriedIds.includes(jobA.id) ? true : undefined),
      5_000,
      "re-dead-lettered job retried after supersede",
    );
    expect(storeA.getHealState(`job:${jobA.id}`)?.deterministicAttempts).toBe(1);

    // 18b. In-flight mergeWorktree rejection after close() writes nothing and triggers no unhandledRejection.
    const rootB = makeTempDir("pf-w7-healer-close-guard-");
    const storeB = await DaemonFactoryStore.open(path.join(rootB, "factory.sqlite"));
    cleanups.push(() => storeB.close());

    const upsertSpy = vi.spyOn(storeB, "upsertHealState");
    let markMergeStarted!: () => void;
    const mergeStarted = new Promise<void>((resolve) => {
      markMergeStarted = resolve;
    });
    let rejectMerge!: (err: Error) => void;
    const mergeGate = new Promise<never>((_resolve, reject) => {
      rejectMerge = reject;
    });

    const healerB = new DaemonFactoryHealer({
      store: storeB,
      enabled: true,
      allowLlmHeal: false,
      maxDeterministicAttempts: 1,
      maxLlmAttempts: 1,
      baseRetryDelayMs: 10,
      isBreakerOpen: () => false,
      mergeWorktree: async () => {
        markMergeStarted();
        return mergeGate;
      },
      retryJob: (jobId) => storeB.retryJob(jobId),
      enqueueHealJob: (params) => storeB.enqueueJob(params),
      raiseDecision: async () => {
        throw new Error("should not escalate after close");
      },
      emitEvent: () => undefined,
    });
    cleanups.push(() => healerB.close());

    healerB.handleEvent({
      seq: 1,
      id: "ev-close-park",
      topic: "factory.worktree.parked",
      source: "server",
      jobId: "close-1",
      conversationId: "job:close-1",
      cwd: rootB,
      payload: { parkReason: "dirty_parent" },
      createdAt: Date.now(),
    });

    await mergeStarted;
    const writesBeforeClose = upsertSpy.mock.calls.length;
    healerB.close();
    rejectMerge(new Error("db closed during shutdown"));
    await new Promise((r) => setTimeout(r, 40));

    expect(upsertSpy.mock.calls.length).toBe(writesBeforeClose);
    expect(storeB.getHealState("worktree:job:close-1")?.status).not.toBe("failed");
    expect(unhandled).toEqual([]);

    // 18c. Concurrent factory.worktree.merged wins over raiseDecision resolve/reject and mergeWorktree incomplete/reject races.
    const rootC = makeTempDir("pf-w7-healer-race-merge-");
    const storeC = await DaemonFactoryStore.open(path.join(rootC, "factory.sqlite"));
    cleanups.push(() => storeC.close());

    const decisionStoreC = new DecisionStore(
      new MeshStore(path.join(rootC, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "healer-c", name: "healer-c", kind: "main" },
    );

    let onRaiseAttempt = async (params: { title: string; body: string; options?: Array<{ id: string; label: string }> }) =>
      decisionStoreC.raise({
        kind: "question",
        title: params.title,
        body: params.body,
        ...(params.options ? { options: params.options } : {}),
      });
    let onMergeAttempt = async () => ({
      merged: false,
      strategy: "merge" as const,
      branch: "b",
      targetBranch: "main",
      cleanedUp: false,
    });

    const healerC = new DaemonFactoryHealer({
      store: storeC,
      enabled: true,
      allowLlmHeal: false,
      maxDeterministicAttempts: 1,
      maxLlmAttempts: 1,
      baseRetryDelayMs: 10,
      isBreakerOpen: () => false,
      mergeWorktree: async () => onMergeAttempt(),
      retryJob: (jobId) => storeC.retryJob(jobId),
      enqueueHealJob: (params) => storeC.enqueueJob(params),
      raiseDecision: async (params) => onRaiseAttempt(params),
      cancelDecision: async ({ id }) => {
        await decisionStoreC.cancel(id, {
          answeredBy: "test-healer",
          via: "test",
          answererKind: "agent",
        });
      },
      emitEvent: () => undefined,
    });
    cleanups.push(() => healerC.close());

    // 18c-i. raiseDecision resolves after concurrent merged -> status stays resolved and raised decision is cancelled.
    let markRaiseStarted!: () => void;
    const raiseStarted = new Promise<void>((resolve) => {
      markRaiseStarted = resolve;
    });
    let releaseRaise!: () => void;
    const raiseGate = new Promise<void>((resolve) => {
      releaseRaise = resolve;
    });
    onRaiseAttempt = async ({ title, body, options }) => {
      markRaiseStarted();
      await raiseGate;
      return decisionStoreC.raise({
        kind: "question",
        title,
        body,
        ...(options ? { options } : {}),
      });
    };

    healerC.handleEvent({
      seq: 1,
      id: "ev-race-conflict",
      topic: "factory.worktree.parked",
      source: "server",
      jobId: "race-1",
      conversationId: "job:race-1",
      cwd: rootC,
      payload: { parkReason: "conflicts", conflicts: ["x.txt"] },
      createdAt: Date.now(),
    });
    await raiseStarted;

    healerC.handleEvent({
      seq: 2,
      id: "ev-race-merged",
      topic: "factory.worktree.merged",
      source: "server",
      jobId: "race-1",
      conversationId: "job:race-1",
      cwd: rootC,
      payload: {},
      createdAt: Date.now(),
    });
    expect(storeC.getHealState("worktree:job:race-1")?.status).toBe("resolved");

    releaseRaise();
    await waitFor(
      async () => ((await decisionStoreC.list({ status: "cancelled" })).length === 1 ? true : undefined),
      5_000,
      "cancelled race decision",
    );
    expect(storeC.getHealState("worktree:job:race-1")?.status).toBe("resolved");
    expect(storeC.getHealState("worktree:job:race-1")?.lastAction).toBe("Merged");
    expect(await decisionStoreC.list({ status: "open" })).toEqual([]);
    expect((await decisionStoreC.list({ status: "cancelled" })).length).toBe(1);

    // 18c-ii. raiseDecision rejects after concurrent merged -> status stays resolved (never overwritten with failed).
    let markRaiseRejectStarted!: () => void;
    const raiseRejectStarted = new Promise<void>((resolve) => {
      markRaiseRejectStarted = resolve;
    });
    let rejectRaise!: (error: Error) => void;
    const raiseRejectGate = new Promise<never>((_resolve, reject) => {
      rejectRaise = reject;
    });
    onRaiseAttempt = async () => {
      markRaiseRejectStarted();
      return raiseRejectGate;
    };
    healerC.handleEvent({
      seq: 3,
      id: "ev-race-conflict-reject",
      topic: "factory.worktree.parked",
      source: "server",
      jobId: "race-2",
      conversationId: "job:race-2",
      cwd: rootC,
      payload: { parkReason: "conflicts", conflicts: ["y.txt"] },
      createdAt: Date.now(),
    });
    await raiseRejectStarted;
    healerC.handleEvent({
      seq: 4,
      id: "ev-race-merged-2",
      topic: "factory.worktree.merged",
      source: "server",
      jobId: "race-2",
      conversationId: "job:race-2",
      cwd: rootC,
      payload: {},
      createdAt: Date.now(),
    });
    rejectRaise(new Error("decision store unavailable"));
    await new Promise((r) => setTimeout(r, 40));
    expect(storeC.getHealState("worktree:job:race-2")?.status).toBe("resolved");
    expect(storeC.getHealState("worktree:job:race-2")?.lastAction).toBe("Merged");
    expect(unhandled).toEqual([]);

    // 18c-iii. mergeWorktree returns incomplete { merged: false, parked: false } after concurrent merged -> status stays resolved, no escalation.
    let markIncMergeStarted!: () => void;
    const incMergeStarted = new Promise<void>((resolve) => {
      markIncMergeStarted = resolve;
    });
    let releaseIncMerge!: () => void;
    const incMergeGate = new Promise<void>((resolve) => {
      releaseIncMerge = resolve;
    });
    onRaiseAttempt = async ({ title, body, options }) =>
      decisionStoreC.raise({
        kind: "question",
        title,
        body,
        ...(options ? { options } : {}),
      });
    onMergeAttempt = async () => {
      markIncMergeStarted();
      await incMergeGate;
      return {
        merged: false,
        strategy: "merge" as const,
        branch: "b",
        targetBranch: "main",
        cleanedUp: false,
      };
    };
    healerC.handleEvent({
      seq: 5,
      id: "ev-race-merge-incomplete",
      topic: "factory.worktree.parked",
      source: "server",
      jobId: "race-3",
      conversationId: "job:race-3",
      cwd: rootC,
      payload: { parkReason: "dirty_parent" },
      createdAt: Date.now(),
    });
    await incMergeStarted;
    healerC.handleEvent({
      seq: 6,
      id: "ev-race-merged-3",
      topic: "factory.worktree.merged",
      source: "server",
      jobId: "race-3",
      conversationId: "job:race-3",
      cwd: rootC,
      payload: {},
      createdAt: Date.now(),
    });
    releaseIncMerge();
    await new Promise((r) => setTimeout(r, 40));
    expect(storeC.getHealState("worktree:job:race-3")?.status).toBe("resolved");
    expect(storeC.getHealState("worktree:job:race-3")?.lastAction).toBe("Merged");
    expect(await decisionStoreC.list({ status: "open" })).toEqual([]);

    // 18c-iv. mergeWorktree rejects after concurrent merged -> status stays resolved, no escalation.
    let markRejectMergeStarted!: () => void;
    const rejectMergeStarted = new Promise<void>((resolve) => {
      markRejectMergeStarted = resolve;
    });
    let rejectMergeRace!: (error: Error) => void;
    const rejectMergeRaceGate = new Promise<never>((_resolve, reject) => {
      rejectMergeRace = reject;
    });
    onMergeAttempt = async () => {
      markRejectMergeStarted();
      return rejectMergeRaceGate;
    };
    healerC.handleEvent({
      seq: 7,
      id: "ev-race-merge-reject",
      topic: "factory.worktree.parked",
      source: "server",
      jobId: "race-4",
      conversationId: "job:race-4",
      cwd: rootC,
      payload: { parkReason: "dirty_parent" },
      createdAt: Date.now(),
    });
    await rejectMergeStarted;
    healerC.handleEvent({
      seq: 8,
      id: "ev-race-merged-4",
      topic: "factory.worktree.merged",
      source: "server",
      jobId: "race-4",
      conversationId: "job:race-4",
      cwd: rootC,
      payload: {},
      createdAt: Date.now(),
    });
    rejectMergeRace(new Error("No active worktree found"));
    await new Promise((r) => setTimeout(r, 40));
    expect(storeC.getHealState("worktree:job:race-4")?.status).toBe("resolved");
    expect(storeC.getHealState("worktree:job:race-4")?.lastAction).toBe("Merged");
    expect(await decisionStoreC.list({ status: "open" })).toEqual([]);
    expect(unhandled).toEqual([]);

    // 18c-v. Incomplete { merged: false, parked: false } merge result increments attempts and marks/escalates instead of hanging in "retrying".
    onMergeAttempt = async () => ({
      merged: false,
      strategy: "merge" as const,
      branch: "b",
      targetBranch: "main",
      cleanedUp: false,
    });
    healerC.handleEvent({
      seq: 9,
      id: "ev-incomplete-merge",
      topic: "factory.worktree.parked",
      source: "server",
      jobId: "inc-1",
      conversationId: "job:inc-1",
      cwd: rootC,
      payload: { parkReason: "dirty_parent" },
      createdAt: Date.now(),
    });
    const incEscalated = await waitFor(
      () => {
        const s = storeC.getHealState("worktree:job:inc-1");
        return s?.status === "escalated" ? s : undefined;
      },
      5_000,
      "incomplete merge escalated instead of staying retrying",
    );
    expect(incEscalated.deterministicAttempts).toBe(1);
    expect(incEscalated.lastError).toContain("did not complete or park");
    expect(incEscalated.decisionId).toBeTruthy();

    // 18c-vi. Merging an already-escalated target resolves heal state and cancels its open decision.
    healerC.handleEvent({
      seq: 10,
      id: "ev-post-escalate-merged",
      topic: "factory.worktree.merged",
      source: "server",
      jobId: "inc-1",
      conversationId: "job:inc-1",
      cwd: rootC,
      payload: {},
      createdAt: Date.now(),
    });
    expect(storeC.getHealState("worktree:job:inc-1")?.status).toBe("resolved");
    await waitFor(
      async () => {
        const cancelled = await decisionStoreC.list({ status: "cancelled" });
        return cancelled.some((d) => d.id === incEscalated.decisionId) ? true : undefined;
      },
      5_000,
      "post-escalation merged decision cancellation",
    );
    expect(await decisionStoreC.list({ status: "open" })).toEqual([]);
  });

  it("19. catches symlink-.. manifest escapes, matches symlinked repo roots, and matches ..foo child dirs", async () => {
    const root = makeTempDir("pf-w7-containment-");
    const outsideDir = path.join(root, "outside");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(path.join(outsideDir, "nested"), { recursive: true });
    fs.mkdirSync(path.join(outsideDir, "sibling"), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.json"), JSON.stringify({ version: 1, schedules: [] }), "utf8");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    fs.symlinkSync(path.join(outsideDir, "nested"), path.join(repoDir, "escape"));

    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());

    // 19a. Schedule cwd with symlink/../segment cannot bypass containment via lexical path.resolve().
    const manifestPath = path.join(repoDir, ".pi", "factory.json");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          version: 1,
          schedules: [
            {
              slug: "escape-cwd",
              kind: "interval",
              intervalMs: 60_000,
              jobKind: "prompt",
              prompt: "escaped",
              cwd: "escape/../sibling",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    const cwdEscapeSync = reconcileRepoManifest(store, repoDir);
    expect(cwdEscapeSync.synced).toBe(false);
    expect(cwdEscapeSync.error).toMatch(/outside repository root/i);

    // 19b. Symlinked .pi/factory.json with symlink/../secret.json target is rejected before reading.
    fs.rmSync(manifestPath);
    fs.symlinkSync("../escape/../secret.json", manifestPath);
    const manifestEscapeSync = reconcileRepoManifest(store, repoDir);
    expect(manifestEscapeSync.synced).toBe(false);
    expect(manifestEscapeSync.error).toMatch(/outside repository root/i);

    // 19c. Symlinked watched repo root matches realpath subdirs, and "..foo" child dirs are treated as inside repo.
    const symlinkTarget = path.join(root, "symlink-target");
    const repoLink = path.join(root, "repo-link");
    fs.mkdirSync(symlinkTarget, { recursive: true });
    fs.symlinkSync(symlinkTarget, repoLink);
    store.upsertRepo(repoLink, { enabled: true });

    const subDir = path.join(fs.realpathSync(symlinkTarget), "sub");
    const dotDotFooDir = path.join(symlinkTarget, "..foo");
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(dotDotFooDir, { recursive: true });

    expect(store.findEnabledRepoForCwd(subDir)?.repoRoot).toBe(path.resolve(repoLink));
    expect(store.findEnabledRepoForCwd(dotDotFooDir)?.repoRoot).toBe(path.resolve(repoLink));
    expect(store.findEnabledRepoForCwd(outsideDir)).toBeUndefined();
  });

  it("20. isolates cross-repo actor lookups, rejects symlink-out & non-regular manifests, and preserves policy hardening", async () => {
    const root = makeTempDir("pf-w7-isolation-policy-");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    const repoC = path.join(root, "repo-c");
    const outsideDir = path.join(root, "outside");
    const childRepo = path.join(repoA, "nested-child");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(path.join(repoC, ".pi"), { recursive: true });
    fs.mkdirSync(path.join(outsideDir, "nested"), { recursive: true });
    fs.mkdirSync(childRepo, { recursive: true });
    fs.symlinkSync(path.join(outsideDir, "nested"), path.join(repoA, "escape"));

    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());

    // 20a. Cross-repo actor lookup isolation: same id/name values across repos never hijack or false-collide.
    const actorInA = store.upsertActor({
      name: "reviewer",
      cwd: repoA,
      definition: { instructions: "A-manual", topics: ["*"] },
    });
    const actorInBById = store.upsertActor({
      id: "reviewer",
      name: "triage",
      cwd: repoB,
      definition: { instructions: "B-explicit-id", topics: ["*"] },
    });
    expect(actorInBById.id).toBe("reviewer");
    expect(store.getActorById(actorInA.id)).toMatchObject({
      id: actorInA.id,
      name: "reviewer",
      cwd: path.resolve(repoA),
      definition: { instructions: "A-manual" },
    });

    const actorInBByName = store.upsertActor({
      name: "reviewer",
      cwd: repoB,
      definition: { instructions: "B-manual", topics: ["*"] },
    });
    expect(actorInBByName.id).not.toBe(actorInBById.id);
    expect(store.getActorByName("reviewer", repoB)?.definition.instructions).toBe("B-manual");
    expect(store.getActor("reviewer", repoA)?.id).toBe(actorInA.id);
    expect(store.getActor("reviewer", repoB)?.id).toBe(actorInBById.id);
    expect(store.getActor(actorInBById.id, repoA)?.id).toBe(actorInA.id);
    expect(store.getActor(actorInBById.id, repoC)).toBeUndefined();
    expect(() =>
      store.upsertActor({
        id: "reviewer",
        name: "hijack",
        cwd: repoA,
        definition: { instructions: "hijack", topics: ["*"] },
      }),
    ).toThrow(/already belongs to/i);

    const engineA = new DaemonFactoryEngine({
      store,
      stateDir: path.join(root, "engine-state"),
      disableTimers: true,
      runPromptJob: async () => ({ result: "ok" }),
      runActorTurn: async () => ({ result: "ok" }),
    });
    cleanups.push(() => engineA.stop());
    const toldA = engineA.tellActor("reviewer", "ping-a", undefined, repoA);
    expect(toldA.actor.id).toBe(actorInA.id);
    const disabledA = engineA.setActorEnabled("reviewer", false, repoA);
    expect(disabledA?.id).toBe(actorInA.id);
    expect(disabledA?.enabled).toBe(false);
    expect(store.getActorById(actorInBById.id)?.enabled).toBe(true);
    expect(await engineA.deleteActor("reviewer", repoA)).toBe(true);
    expect(store.getActorById(actorInA.id)).toBeUndefined();
    expect(store.getActorById(actorInBById.id)?.name).toBe("triage");

    fs.writeFileSync(
      path.join(repoC, ".pi", "factory.json"),
      JSON.stringify({
        version: 1,
        schedules: [{ slug: "keep-c", kind: "interval", intervalMs: 60_000, prompt: "hi", enabled: false }],
        actors: [{ slug: "rev-c", name: "reviewer", definition: { instructions: "C-manifest", topics: ["*"] } }],
      }),
      "utf8",
    );
    const syncC = reconcileRepoManifest(store, repoC);
    expect(syncC.synced).toBe(true);
    expect(syncC.actorsUpserted).toBe(1);
    const initialRevC = store.getActorByName("reviewer", repoC);
    expect(initialRevC).toBeDefined();

    // Manifest actor can move across subdirectories inside the same repo without triggering cross-repo move guard.
    const subActorDir = path.join(repoC, "packages", "worker");
    fs.mkdirSync(subActorDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoC, ".pi", "factory.json"),
      JSON.stringify({
        version: 1,
        schedules: [{ slug: "keep-c", kind: "interval", intervalMs: 60_000, prompt: "hi", enabled: false }],
        actors: [{ slug: "rev-c", name: "reviewer", cwd: "packages/worker", definition: { instructions: "C-manifest-sub", topics: ["*"] } }],
      }),
      "utf8",
    );
    const moveC = reconcileRepoManifest(store, repoC);
    expect(moveC.synced).toBe(true);
    expect(store.getActorByName("reviewer", subActorDir)?.id).toBe(initialRevC?.id);

    // Malformed verify/autoMerge fields in .pi/factory.json schedules fail closed into lastError without deleting valid schedules.
    fs.writeFileSync(
      path.join(repoC, ".pi", "factory.json"),
      JSON.stringify({
        version: 1,
        schedules: [
          {
            slug: "bad-automerge",
            kind: "interval",
            intervalMs: 60_000,
            payload: { prompt: "hi", autoMerge: "false" },
          },
        ],
      }),
      "utf8",
    );
    const badAutoMergeSync = reconcileRepoManifest(store, repoC);
    expect(badAutoMergeSync.synced).toBe(false);
    expect(badAutoMergeSync.error).toMatch(/Invalid autoMerge configuration/i);
    expect(store.listSchedules().some((s) => s.name === "keep-c")).toBe(true);

    fs.writeFileSync(
      path.join(repoC, ".pi", "factory.json"),
      JSON.stringify({
        version: 1,
        schedules: [
          {
            slug: "bad-verify",
            kind: "interval",
            intervalMs: 60_000,
            prompt: "hi",
            verify: { maxFixRounds: "3" },
          },
        ],
      }),
      "utf8",
    );
    const badVerifySync = reconcileRepoManifest(store, repoC);
    expect(badVerifySync.synced).toBe(false);
    expect(badVerifySync.error).toMatch(/verify\.maxFixRounds must be a finite number/i);
    expect(store.listSchedules().some((s) => s.name === "keep-c")).toBe(true);

    // 20b. Directory at .pi/factory.json fails closed as non-regular file and preserves existing manifest entries.
    fs.rmSync(path.join(repoC, ".pi", "factory.json"));
    fs.mkdirSync(path.join(repoC, ".pi", "factory.json"), { recursive: true });
    const dirSync = reconcileRepoManifest(store, repoC);
    expect(dirSync.synced).toBe(false);
    expect(dirSync.error).toMatch(/regular file/i);
    expect(store.listSchedules().some((s) => s.name === "keep-c")).toBe(true);

    // 20c. Symlink & dangling-symlink & lexical-.. escaping watched repo never match findEnabledRepoForCwd, and canonical depth beats long parent symlink.
    const longParentLink = path.join(root, "very-long-parent-repository-symlink-alias-for-precedence-check");
    fs.symlinkSync(repoA, longParentLink);
    store.upsertRepo(longParentLink, { enabled: true });
    store.upsertRepo(childRepo, { enabled: true });
    fs.symlinkSync(path.join(outsideDir, "nonexistent"), path.join(repoA, "dangling-escape"));

    expect(store.findEnabledRepoForCwd(path.join(repoA, "escape"))).toBeUndefined();
    expect(store.findEnabledRepoForCwd(path.join(repoA, "dangling-escape"))).toBeUndefined();
    expect(store.findEnabledRepoForCwd(`${repoA}${path.sep}escape${path.sep}..${path.sep}inside`)).toBeUndefined();
    const childWorkDir = path.join(childRepo, "sub");
    fs.mkdirSync(childWorkDir, { recursive: true });
    expect(store.findEnabledRepoForCwd(childWorkDir)?.repoRoot).toBe(path.resolve(childRepo));

    // 20d. End-to-end #resolveJobPipelinePolicy preserves strict verify hardening and rejects invalid autoMerge.
    const policyRoot = makeTempDir("pf-w7-policy-e2e-");
    const agentDir = path.join(policyRoot, "agent");
    const policyRepo = path.join(policyRoot, "repo");
    initGitRepo(policyRepo);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(policyRepo, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(policyRepo, ".pi", "fabric.json"),
      JSON.stringify({
        agents: {
          codingPipeline: {
            defaultAutoMerge: true,
            defaultVerifyCommand: "true",
            protectTests: "existing",
          },
        },
      }),
      "utf8",
    );

    const fixture = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("done");
      }
      const promptText = lastMessageText(ctx.messages);
      const targetFile = promptText.includes("EXISTING_OK")
        ? "tests/added-existing.test.ts"
        : "tests/added.test.ts";
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `await pi.write({ path: ${JSON.stringify(targetFile)}, content: "// added test\\n" }); return "wrote";`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });

    const h = await startHarness(fixture, { root: policyRoot, initRepo: false });
    await h.client.factoryReposWatch(policyRepo);

    // Live RPC actor isolation check (`name` vs `id` across repos).
    const rpcRepoA = path.join(policyRoot, "rpc-repo-a");
    const rpcRepoB = path.join(policyRoot, "rpc-repo-b");
    fs.mkdirSync(rpcRepoA, { recursive: true });
    fs.mkdirSync(rpcRepoB, { recursive: true });
    const actorRpcA = await h.client.factoryUpsertActor({
      name: "reviewer",
      cwd: rpcRepoA,
      definition: { instructions: "rpc-A" },
    });
    const actorRpcBById = await h.client.factoryUpsertActor({
      id: "reviewer",
      name: "triage",
      cwd: rpcRepoB,
      definition: { instructions: "rpc-B-id" },
    });
    const actorRpcBByName = await h.client.factoryUpsertActor({
      name: "reviewer",
      cwd: rpcRepoB,
      definition: { instructions: "rpc-B-name" },
    });
    expect((await h.client.call<{ id: string } | null>("factory.actors.get", { name: "reviewer", cwd: rpcRepoB }))?.id).toBe(
      actorRpcBByName.id,
    );
    expect((await h.client.call<{ id: string } | null>("factory.actors.get", { id: "reviewer", cwd: rpcRepoA }))?.id).toBe(
      actorRpcA.id,
    );
    expect((await h.client.call<{ id: string } | null>("factory.actors.get", { name: "reviewer", cwd: rpcRepoA }))?.id).toBe(
      actorRpcA.id,
    );
    expect(await h.client.call<{ id: string } | null>("factory.actors.get", { name: "reviewer", cwd: policyRepo })).toBeNull();
    expect(await h.client.call<{ deleted: boolean }>("factory.actors.delete", { name: "reviewer", cwd: rpcRepoA })).toEqual({
      deleted: true,
    });
    expect((await h.client.call<{ id: string } | null>("factory.actors.get", { id: actorRpcBById.id, cwd: rpcRepoB }))?.id).toBe(
      actorRpcBById.id,
    );
    expect(
      await h.client.call<{ id: string } | null>("factory.actors.get", {
        id: actorRpcBById.id,
        name: "reviewer",
        cwd: rpcRepoB,
      }),
    ).toBeNull();
    await expect(h.client.call("factory.actors.get", { id: actorRpcBById.id, cwd: "" })).rejects.toThrow(
      /non-empty string/i,
    );
    const disabledRpcBById = await h.client.factoryActorSetEnabled(actorRpcBById.id, false, rpcRepoB);
    expect(disabledRpcBById.actor.id).toBe(actorRpcBById.id);
    expect(disabledRpcBById.actor.enabled).toBe(false);
    expect((await h.client.factoryGetActor("reviewer", rpcRepoB))?.id).toBe(actorRpcBById.id);
    expect(
      (await h.client.call<{ id: string; enabled: boolean } | null>("factory.actors.get", {
        name: "reviewer",
        cwd: rpcRepoB,
      }))?.enabled,
    ).toBe(true);
    expect((await h.client.call<{ id: string } | null>("factory.actors.get", { name: "triage", cwd: rpcRepoB }))?.id).toBe(
      actorRpcBById.id,
    );

    await expect(
      h.client.factoryEnqueueJob({
        prompt: "invalid autoMerge should fail",
        cwd: policyRepo,
        maxAttempts: 1,
        worktree: true,
        autoCommit: true,
        autoMerge: "false" as unknown as boolean,
      }),
    ).rejects.toThrow(/Invalid autoMerge configuration/i);
    await expect(
      h.client.factoryEnqueueJob({
        prompt: "invalid nested autoMerge cleanup should fail",
        cwd: policyRepo,
        maxAttempts: 1,
        autoMerge: { cleanup: "false" as unknown as boolean },
      }),
    ).rejects.toThrow(/autoMerge\.cleanup must be a boolean/i);
    await expect(
      h.client.factoryEnqueueJob({
        prompt: "invalid verify maxFixRounds should fail",
        cwd: policyRepo,
        maxAttempts: 1,
        verify: { maxFixRounds: "3" as unknown as number },
      }),
    ).rejects.toThrow(/verify\.maxFixRounds must be a finite number/i);
    await expect(
      h.client.factoryUpsertSchedule({
        name: "bad-schedule-automerge",
        kind: "interval",
        intervalMs: 60_000,
        cwd: policyRepo,
        payload: { prompt: "invalid", autoMerge: { cleanup: "false" } },
      }),
    ).rejects.toThrow(/autoMerge\.cleanup must be a boolean/i);
    await expect(
      h.client.factoryUpsertSchedule({
        name: "bad-schedule-verify",
        kind: "interval",
        intervalMs: 60_000,
        cwd: policyRepo,
        payload: { prompt: "invalid", verify: { maxFixRounds: "3" } },
      }),
    ).rejects.toThrow(/verify\.maxFixRounds must be a finite number/i);

    // Concurrent unwatch + sync on a watched manifest repo never resurrects the repo or leaves orphaned manifest entries.
    const raceRepo = path.join(policyRoot, "race-unwatch-sync");
    fs.mkdirSync(path.join(raceRepo, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(raceRepo, ".pi", "factory.json"),
      JSON.stringify({
        version: 1,
        schedules: [{ slug: "race-sched", kind: "interval", intervalMs: 60_000, prompt: "hi", enabled: false }],
        actors: [{ slug: "race-actor", name: "race-actor", definition: { instructions: "race" } }],
      }),
      "utf8",
    );
    await h.client.factoryReposWatch(raceRepo);
    expect((await h.client.factoryListActors(raceRepo)).actors).toHaveLength(1);
    const [unwatchRace] = await Promise.all([
      h.client.factoryReposUnwatch(raceRepo),
      h.client.factoryReposSync(),
    ]);
    expect(unwatchRace.removed).toBe(true);
    const reposAfterRace = (await h.client.factoryReposList()).repos;
    expect(reposAfterRace.some((r) => r.repoRoot === path.resolve(raceRepo))).toBe(false);
    expect((await h.client.factoryListActors(raceRepo)).actors).toEqual([]);
    expect((await h.client.factoryListSchedules()).schedules.some((s) => s.cwd === path.resolve(raceRepo))).toBe(false);
    expect(fs.existsSync(path.join(policyRepo, "tests", "added.test.ts"))).toBe(false);

    // Unresolvable exact model fails in #runFactoryPromptJob after worktree creation without leaking git worktree or branch.
    const initialBranches = execFileSync("git", ["branch", "--format=%(refname:short)"], {
      cwd: policyRepo,
      encoding: "utf8",
    });
    const launchFailJob = await h.client.factoryEnqueueJob({
      prompt: "unresolvable exact model should clean up fresh worktree",
      cwd: policyRepo,
      maxAttempts: 1,
      worktree: true,
      model: "nonexistent-provider/nonexistent-model",
      modelMatch: "exact",
    });
    const deadLaunchFail = await waitFor(
      async () => {
        const j = await h.client.factoryGetJob(launchFailJob.id);
        return j?.status === "DeadLetter" ? j : undefined;
      },
      20_000,
      "launch failure DeadLetter",
    );
    expect(deadLaunchFail.error).toMatch(/nonexistent/i);
    const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: policyRepo,
      encoding: "utf8",
    });
    const wtPaths = wtList
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
    expect(wtPaths).toEqual([fs.realpathSync(policyRepo)]);
    const afterBranches = execFileSync("git", ["branch", "--format=%(refname:short)"], {
      cwd: policyRepo,
      encoding: "utf8",
    });
    expect(afterBranches).toBe(initialBranches);

    const strictJob = await h.client.factoryEnqueueJob({
      prompt: "STRICT_TEST adding a new test file must be blocked",
      cwd: policyRepo,
      maxAttempts: 1,
      worktree: true,
      autoCommit: true,
      verify: { command: "true", protectTests: "strict" },
    });
    const deadStrict = await waitFor(
      async () => {
        const j = await h.client.factoryGetJob(strictJob.id);
        return j?.status === "DeadLetter" ? j : undefined;
      },
      20_000,
      "strict verify tamper DeadLetter",
    );
    expect(deadStrict.error).toMatch(/oracle tampered:.*tests\/added\.test\.ts/i);

    const existingJob = await h.client.factoryEnqueueJob({
      prompt: "EXISTING_OK adding a new test file is allowed under existing",
      cwd: policyRepo,
      maxAttempts: 1,
      worktree: true,
      autoCommit: true,
      verify: { command: "true" },
    });
    const completedExisting = await waitFor(
      async () => {
        const j = await h.client.factoryGetJob(existingJob.id);
        return j?.status === "Completed" ? j : undefined;
      },
      20_000,
      "existing verify policy completion",
    );
    expect(completedExisting.mergeOutcome).toBe("merged");
    expect(fs.existsSync(path.join(policyRepo, "tests", "added-existing.test.ts"))).toBe(true);
  }, 45_000);
});
