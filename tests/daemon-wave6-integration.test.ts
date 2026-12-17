import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { FabricDaemonClient, FabricDaemonServer } from "../src/daemon.js";
import { DaemonFactoryStore } from "../src/daemon/factory-store.js";
import { DAEMON_STATE_SCHEMA_VERSION, resolveDaemonPaths, type DaemonFactoryEvent } from "../src/daemon/protocol.js";
import { WorktreeManager } from "../src/agents/worktree-manager.js";
import { DecisionStore } from "../src/decisions/store.js";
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
  git(repoDir, "config", "user.email", "wave6-test@example.com");
  git(repoDir, "config", "user.name", "Wave 6 Test");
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
  faux.setResponses(Array.from({ length: 160 }, () => handler as never));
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
  label = "Wave 6 condition",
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
  buildHash: string;
  server: FabricDaemonServer;
  client: FabricDaemonClient;
}

async function startHarness(
  fixture: ReturnType<typeof createOfflineModels>,
  options: {
    root?: string;
    factoryMaxRssMb?: number;
    factoryMaxConcurrent?: number;
    initRepo?: boolean;
  } = {},
): Promise<Harness> {
  const root = options.root ?? makeTempDir("pf-w6-");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "run");
  const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
  const repoDir = path.join(root, "repo");
  const buildHash = `testwave6${path.basename(root).slice(-6)}`;
  if (options.initRepo !== false && !fs.existsSync(path.join(repoDir, ".git"))) {
    initGitRepo(repoDir);
  } else {
    fs.mkdirSync(repoDir, { recursive: true });
  }
  const server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash,
    maxShards: 1,
    idleExitMs: 0,
    inProcessShards: true,
    models: fixture.models,
    listModels: fixture.listModels,
    defaultModel: fixture.defaultModel,
    ...(options.factoryMaxRssMb !== undefined ? { factoryMaxRssMb: options.factoryMaxRssMb } : {}),
    ...(options.factoryMaxConcurrent !== undefined ? { factoryMaxConcurrent: options.factoryMaxConcurrent } : {}),
  });
  cleanups.push(() => server.close());
  const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash });
  expect(client).toBeDefined();
  cleanups.push(() => client!.close());
  return { root, agentDir, runtimeDir, stateDir, repoDir, buildHash, server, client: client! };
}

describe("FabricDaemonServer Wave 6 integration", () => {
  it("dispatches factory.job.completed to subscribed actors, suppresses self-origin and actor_turn.* stars, enforces hop cap, and propagates origin via shard", async () => {
    let relayEnqueuedFollowup = false;
    const fixture = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (
        prompt.includes("relay-watcher") &&
        prompt.includes("topic: factory.job.completed") &&
        !relayEnqueuedFollowup
      ) {
        relayEnqueuedFollowup = true;
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `
                const events = await factory.events({ topic: "factory.job.*" });
                const job = await factory.enqueue({ prompt: "followup-from-actor", worktree: false });
                return { seenEvents: events.length, jobId: job.id };
              `,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage(`ack:${prompt.slice(0, 60)}`);
    });

    const h = await startHarness(fixture);

    // 1. Star actor subscribes to "*" — must react to factory.job.completed, NEVER factory.actor_turn.*
    const starActor = await h.client.factoryUpsertActor({
      name: "star-watcher",
      cwd: h.repoDir,
      definition: {
        instructions: "STAR_ACTOR",
        topics: ["*"],
        timeoutMs: 10_000,
      },
    });

    // 2. Self-origin actor subscribes explicitly to factory.actor_turn.completed — must NOT trigger itself
    const selfActor = await h.client.factoryUpsertActor({
      name: "self-watcher",
      cwd: h.repoDir,
      definition: {
        instructions: "SELF_ACTOR",
        topics: ["factory.actor_turn.completed"],
        timeoutMs: 10_000,
      },
    });

    // 3. Relay actor subscribes to factory.job.completed and enqueues a follow-up job via shard fabric_exec
    const relayActor = await h.client.factoryUpsertActor({
      name: "relay-watcher",
      cwd: h.repoDir,
      definition: {
        instructions: "RELAY_ACTOR",
        topics: ["factory.job.completed"],
        timeoutMs: 10_000,
      },
    });

    // Seed a job at hopDepth=2 so relayActor's turn runs at hopDepth=3 and its follow-up job completes at hopDepth=3 (capped!).
    const seedJob = await h.client.factoryEnqueueJob({
      prompt: "seed-work",
      cwd: h.repoDir,
      worktree: false,
      payload: { hopDepth: 2 },
    });

    await waitFor(async () => {
      const j = await h.client.factoryGetJob(seedJob.id);
      return j?.status === "Completed" ? j : undefined;
    }, 15_000, "seed job completion");

    // Wait for both starActor and relayActor to finish their triggered turns + relay follow-up job.
    await waitFor(async () => {
      const { jobs } = await h.client.factoryListJobs({ limit: 50 });
      const relayTurn = jobs.find(
        (j) =>
          j.kind === "actor_turn" &&
          j.payload.actorId === relayActor.id &&
          j.status === "Completed",
      );
      const followupJob = jobs.find(
        (j) =>
          j.kind === "prompt" &&
          j.payload.prompt === "followup-from-actor" &&
          j.status === "Completed",
      );
      const starTurn = jobs.find(
        (j) =>
          j.kind === "actor_turn" &&
          j.payload.actorId === starActor.id &&
          j.status === "Completed",
      );
      return relayTurn && followupJob && starTurn ? { relayTurn, followupJob, starTurn } : undefined;
    }, 15_000, "actor turns and followup job");

    // Let any potential runaway chain settle briefly.
    await new Promise((r) => setTimeout(r, 250));

    const { jobs: allJobs } = await h.client.factoryListJobs({ limit: 100 });
    const followupJob = allJobs.find((j) => j.payload.prompt === "followup-from-actor")!;
    expect(followupJob.payload.originActorId).toBe(relayActor.id);
    expect(followupJob.payload.hopDepth).toBe(3);

    // Follow-up job completed at hopDepth=3, so relayActor & starActor must NOT trigger a second time!
    expect(allJobs.filter((j) => j.kind === "actor_turn" && j.payload.actorId === relayActor.id)).toHaveLength(1);
    expect(allJobs.filter((j) => j.kind === "actor_turn" && j.payload.actorId === starActor.id)).toHaveLength(1);

    // Self-actor: another actor completing at hopDepth 0 triggers selfActor, whereas selfActor's own completion does NOT trigger itself.
    const otherActor = await h.client.factoryUpsertActor({
      name: "other-actor",
      cwd: h.repoDir,
      definition: {
        instructions: "OTHER_ACTOR",
        topics: [],
        timeoutMs: 10_000,
      },
    });
    await h.client.factoryTellActor(otherActor.id, "hello-other", undefined, h.repoDir);
    await h.client.factoryTellActor(selfActor.id, "hello-self", undefined, h.repoDir);

    await waitFor(async () => {
      const { jobs } = await h.client.factoryListJobs({ kind: "actor_turn", limit: 100 });
      const selfDone = jobs.filter((j) => j.payload.actorId === selfActor.id && j.status === "Completed");
      return selfDone.length >= 2 ? selfDone : undefined;
    }, 15_000, "selfActor turns");
    await new Promise((r) => setTimeout(r, 200));

    const { jobs: finalJobs } = await h.client.factoryListJobs({ kind: "actor_turn", limit: 100 });
    const selfTurns = finalJobs.filter((j) => j.payload.actorId === selfActor.id);
    // 1 manual tellActor + 1 triggered from otherActor.id (never from selfActor's own turns!)
    expect(selfTurns).toHaveLength(2);

    const { events } = await h.client.factoryEventsList({ topic: "factory.actor_turn.completed", limit: 50 });
    const selfEvents = events.filter((e) => e.originActorId === selfActor.id);
    expect(selfEvents.length).toBeGreaterThanOrEqual(2);
    for (const selfEv of selfEvents) {
      expect(selfTurns.some((t) => t.idempotencyKey === `factory:${selfActor.id}:${selfEv.seq}`)).toBe(false);
    }

    // Star actor never received any factory.actor_turn.completed job.
    const starTurns = allJobs.filter((j) => j.kind === "actor_turn" && j.payload.actorId === starActor.id);
    expect(starTurns.every((t) => (t.payload.data as { topic?: string } | undefined)?.topic === "factory.job.completed")).toBe(true);
  }, 30_000);

  it("recovers an in-flight coding pipeline job across daemon restart without resetting worktree or repeating initial turn, and clears stale missing-worktree checkpoints", async () => {
    const root = makeTempDir("pf-w6-resume-");
    let initialTurnRuns = 0;
    let repairTurnRuns = 0;
    let worktreeCreatedDir: string | undefined;

    const fixture1 = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("Verification failed (repair round")) {
        repairTurnRuns += 1;
        return fauxAssistantMessage("unexpected repair in server1");
      }
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("initial turn done");
      }
      initialTurnRuns += 1;
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `return await pi.write({ path: "feature.txt", content: "from-initial-turn\\n" });`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });

    const h1 = await startHarness(fixture1, { root });
    // First server verify script writes verify-started.flag and waits until aborted by server1.close().
    // On resume in server2, verify-started.flag already exists so it fails fast to enter repair, which creates gate.ok.
    const verifyCmd =
      "node -e \"const fs=require('fs'); if (fs.existsSync('feature.txt') && fs.existsSync('gate.ok')) process.exit(0); if (fs.existsSync('verify-started.flag')) process.exit(1); fs.writeFileSync('verify-started.flag','1'); setTimeout(()=>{}, 30000);\"";

    const job = await h1.client.factoryEnqueueJob({
      prompt: "build feature",
      cwd: h1.repoDir,
      worktree: true,
      autoCommit: true,
      maxAttempts: 3,
      verify: { command: verifyCmd, maxFixRounds: 2, timeoutMs: 30_000 },
    });

    const inFlight = await waitFor(async () => {
      const j = await h1.client.factoryGetJob(job.id);
      const wtPath = j?.checkpoint?.worktree?.path;
      if (
        j?.checkpoint &&
        j.checkpoint.stage === "initial_turn_done" &&
        wtPath &&
        fs.existsSync(path.join(wtPath, "verify-started.flag"))
      ) {
        return j;
      }
      return undefined;
    }, 15_000, "initial_turn_done checkpoint during verify");

    expect(initialTurnRuns).toBe(1);
    expect(repairTurnRuns).toBe(0);
    worktreeCreatedDir = inFlight.checkpoint?.worktree?.path;
    expect(worktreeCreatedDir && fs.existsSync(path.join(worktreeCreatedDir, "feature.txt"))).toBe(true);

    // Simulate daemon stop/crash mid-pipeline.
    h1.client.close();
    await h1.server.close();
    expect(fs.existsSync(path.join(worktreeCreatedDir!, "feature.txt"))).toBe(true);

    // Start fresh server on same runtime/state dirs with high RSS initially so we can inspect checkpoint.resumable === true before claim.
    let rssBytes = 500 * 1024 * 1024;
    vi.spyOn(process, "memoryUsage").mockImplementation(() => ({
      rss: rssBytes,
      heapTotal: 64 * 1024 * 1024,
      heapUsed: 32 * 1024 * 1024,
      external: 0,
      arrayBuffers: 0,
    }));

    const fixture2 = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("Verification failed (repair round")) {
        repairTurnRuns += 1;
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `return await pi.write({ path: "gate.ok", content: "ok\\n" });`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("gate fixed");
      }
      initialTurnRuns += 1;
      return fauxAssistantMessage("unexpected initial turn repeat");
    });

    const h2 = await startHarness(fixture2, { root, factoryMaxRssMb: 100 });
    const recovered = await h2.client.factoryGetJob(job.id);
    expect(recovered?.checkpoint?.resumable).toBe(true);
    expect(recovered?.checkpoint?.worktree?.path).toBe(worktreeCreatedDir);

    // Lower RSS below watermark so the recovered job resumes and finishes.
    rssBytes = 20 * 1024 * 1024;
    const completed = await waitFor(async () => {
      const j = await h2.client.factoryGetJob(job.id);
      if (j?.status === "Completed") return j;
      if (j?.status === "DeadLetter") throw new Error(`Job dead-lettered: ${j.error}`);
      return undefined;
    }, 15_000, "resumed job completion");

    expect(initialTurnRuns).toBe(1);
    expect(repairTurnRuns).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(path.join(worktreeCreatedDir!, "feature.txt"))).toBe(true);
    expect(fs.existsSync(path.join(worktreeCreatedDir!, "gate.ok"))).toBe(true);
    expect(completed.checkpoint).toBeUndefined();
    expect((completed.result as { pipeline?: { commit?: { committed?: boolean } } }).pipeline?.commit?.committed).toBe(true);

    // Now test stale checkpoint fallback when worktree is deleted from disk before restart.
    let staleInitialRuns = 0;
    const staleFixture1 = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("stale init done");
      }
      staleInitialRuns += 1;
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `return await pi.write({ path: "stale.txt", content: "v1\\n" });`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });

    const staleRoot = makeTempDir("pf-w6-stale-");
    const hs1 = await startHarness(staleFixture1, { root: staleRoot });
    const staleJob = await hs1.client.factoryEnqueueJob({
      prompt: "stale test",
      cwd: hs1.repoDir,
      worktree: true,
      autoCommit: true,
      maxAttempts: 3,
      verify: {
        command:
          "node -e \"const fs=require('fs'); if (fs.existsSync('gate2.ok')) process.exit(0); if (fs.existsSync('verify-started.flag')) process.exit(1); fs.writeFileSync('verify-started.flag','1'); setTimeout(()=>{}, 30000);\"",
        maxFixRounds: 2,
        timeoutMs: 30_000,
      },
    });
    const staleCpJob = await waitFor(async () => {
      const j = await hs1.client.factoryGetJob(staleJob.id);
      const wtPath = j?.checkpoint?.worktree?.path;
      return j?.checkpoint && wtPath && fs.existsSync(path.join(wtPath, "verify-started.flag")) ? j : undefined;
    }, 15_000, "stale checkpoint");
    const staleWtPath = staleCpJob.checkpoint!.worktree!.path;
    hs1.client.close();
    await hs1.server.close();

    // Remove the worktree directory on disk so the checkpoint is stale/non-resumable.
    fs.rmSync(staleWtPath, { recursive: true, force: true });

    const staleFixture2 = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("fresh init done");
      }
      staleInitialRuns += 1;
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `return await pi.write({ path: "gate2.ok", content: "ok\\n" });`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });
    const hs2 = await startHarness(staleFixture2, { root: staleRoot });
    const staleDone = await waitFor(async () => {
      const j = await hs2.client.factoryGetJob(staleJob.id);
      return j?.status === "Completed" ? j : undefined;
    }, 15_000, "stale fallback completion");
    expect(staleInitialRuns).toBe(2);
    expect(staleDone.checkpoint).toBeUndefined();
  }, 60_000);

  it("supports operator control plane RPCs: events list/watch/unwatch, actor setEnabled, decisions list/answer/cancel, and worktree events", async () => {
    const fixture = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (ctx.messages.some((m) => m.role === "toolResult")) {
        return fauxAssistantMessage("done");
      }
      if (prompt.includes("CREATE_CONFLICT_FILE")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `return await pi.write({ path: "shared.txt", content: "branch-conflict\\n" });`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (prompt.includes("CREATE_CLEAN_FILE")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `return await pi.write({ path: "clean.txt", content: "clean\\n" });`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage(`actor-ok:${prompt.slice(0, 40)}`);
    });

    const h = await startHarness(fixture);

    const watchedEvents: DaemonFactoryEvent[] = [];
    const watchSub = await h.client.factoryEventsWatch({ topics: ["factory.*"] }, (ev) => {
      watchedEvents.push(ev);
    });

    // 1. Actor setEnabled: disable prevents dispatch; re-enable resumes on new jobs.
    const actor = await h.client.factoryUpsertActor({
      name: "toggle-actor",
      cwd: h.repoDir,
      definition: { instructions: "Toggle test", topics: ["factory.job.completed"], timeoutMs: 10_000 },
    });
    const disabled = await h.client.factoryActorSetEnabled(actor.id, false, h.repoDir);
    expect(disabled.actor.enabled).toBe(false);

    const jobWhileDisabled = await h.client.factoryEnqueueJob({ prompt: "while-disabled", cwd: h.repoDir, worktree: false });
    await waitFor(async () => {
      const j = await h.client.factoryGetJob(jobWhileDisabled.id);
      return j?.status === "Completed" ? j : undefined;
    });
    await new Promise((r) => setTimeout(r, 150));
    const { jobs: jobsAfterDisabled } = await h.client.factoryListJobs({ kind: "actor_turn", limit: 20 });
    expect(jobsAfterDisabled.filter((j) => j.payload.actorId === actor.id)).toHaveLength(0);

    const enabled = await h.client.factoryActorSetEnabled("toggle-actor", true, h.repoDir);
    expect(enabled.actor.enabled).toBe(true);
    const jobWhileEnabled = await h.client.factoryEnqueueJob({ prompt: "while-enabled", cwd: h.repoDir, worktree: false });
    await waitFor(async () => {
      const { jobs } = await h.client.factoryListJobs({ kind: "actor_turn", limit: 20 });
      return jobs.find((j) => j.payload.actorId === actor.id && j.status === "Completed");
    });
    expect(jobWhileEnabled.id).toBeTruthy();

    // 2. Decisions RPCs + events: list, answer, cancel (+ created via DecisionStore).
    // Calling factoryDecisionsList initializes the server's DecisionStore watcher for repoDir.
    expect((await h.client.factoryDecisionsList({ cwd: h.repoDir })).decisions).toEqual([]);
    const mesh = new MeshStore(path.join(h.repoDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000);
    const dStore = new DecisionStore(mesh, { id: "agent-1", name: "agent-1", kind: "agent" });
    const d1 = await dStore.raise({
      kind: "question",
      title: "Deploy target?",
      body: "Pick environment",
      options: [{ id: "staging", label: "Staging" }, { id: "prod", label: "Prod" }],
    });
    const d2 = await dStore.raise({
      kind: "question",
      title: "Keep artifact?",
      input: "text",
    });

    const openList = await h.client.factoryDecisionsList({ cwd: h.repoDir, status: "open" });
    expect(openList.decisions.map((d) => d.id).sort()).toEqual([d1.id, d2.id].sort());

    const ansRes = await h.client.factoryDecisionsAnswer({
      cwd: h.repoDir,
      id: d1.id,
      answer: "staging",
      note: "verify first",
    });
    expect(ansRes.decision.status).toBe("answered");

    const cancelRes = await h.client.factoryDecisionsCancel({
      cwd: h.repoDir,
      id: d2.id,
      reason: "superseded",
    });
    expect(cancelRes.decision.status).toBe("cancelled");

    // 3. Worktree events: parked (conflict) and merged (clean).
    const conflictJob = await h.client.factoryEnqueueJob({
      prompt: "CREATE_CONFLICT_FILE",
      cwd: h.repoDir,
      worktree: true,
      autoCommit: true,
    });
    await waitFor(async () => {
      const j = await h.client.factoryGetJob(conflictJob.id);
      return j?.status === "Completed" ? j : undefined;
    });
    // Advance main on shared.txt so merging conflictJob parks with conflicts.
    fs.writeFileSync(path.join(h.repoDir, "shared.txt"), "main-conflict\n", "utf8");
    git(h.repoDir, "add", "shared.txt");
    git(h.repoDir, "commit", "-m", "main conflict");

    const parkedMerge = await h.client.factoryMergeJob(conflictJob.id, { strategy: "merge", parkOnDirtyParent: true });
    expect(parkedMerge.parked).toBe(true);
    expect(parkedMerge.parkReason).toBe("conflicts");

    const cleanJob = await h.client.factoryEnqueueJob({
      prompt: "CREATE_CLEAN_FILE",
      cwd: h.repoDir,
      worktree: true,
      autoCommit: true,
    });
    await waitFor(async () => {
      const j = await h.client.factoryGetJob(cleanJob.id);
      return j?.status === "Completed" ? j : undefined;
    });
    const cleanMerge = await h.client.factoryMergeJob(cleanJob.id, { cleanup: true });
    expect(cleanMerge.merged).toBe(true);

    await waitFor(() => {
      const topics = watchedEvents.map((e) => e.topic);
      return topics.includes("factory.decision.created") &&
        topics.includes("factory.decision.answered") &&
        topics.includes("factory.decision.cancelled") &&
        topics.includes("factory.worktree.parked") &&
        topics.includes("factory.worktree.merged")
        ? true
        : undefined;
    });

    // Unwatch stops further deliveries.
    const countBeforeUnwatch = watchedEvents.length;
    await h.client.factoryEventsUnwatch(watchSub.subscriptionId);
    await h.client.factoryEnqueueJob({ prompt: "after-unwatch", cwd: h.repoDir, worktree: false });
    await waitFor(async () => {
      const { events } = await h.client.factoryEventsList({ topic: "factory.job.completed", limit: 50 });
      return events.length >= 5 ? events : undefined;
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(watchedEvents.length).toBe(countBeforeUnwatch);

    const { events: decisionEvents } = await h.client.factoryEventsList({ topic: "factory.decision.*", limit: 50 });
    expect(decisionEvents.map((e) => e.topic)).toEqual(
      expect.arrayContaining(["factory.decision.created", "factory.decision.answered", "factory.decision.cancelled"]),
    );
  });

  it("observes RSS backpressure hysteresis without flapping inside the watermark band", async () => {
    const mib = 1024 * 1024;
    let currentRss = 90 * mib;
    vi.spyOn(process, "memoryUsage").mockImplementation(() => ({
      rss: currentRss,
      heapTotal: 64 * mib,
      heapUsed: 32 * mib,
      external: 0,
      arrayBuffers: 0,
    }));

    const fixture = createOfflineModels(() => fauxAssistantMessage("ok"));
    const h = await startHarness(fixture, { factoryMaxRssMb: 100 });

    const s0 = await h.client.factoryStatus();
    expect(s0.rssBackpressure).toBe(false);
    expect(s0.rssLimitBytes).toBe(100 * mib);

    // Cross high watermark (100 MiB) -> active.
    currentRss = 105 * mib;
    await waitFor(async () => {
      const s = await h.client.factoryStatus();
      return s.rssBackpressure === true ? s : undefined;
    }, 10_000, "RSS backpressure active");

    // Drop into hysteresis band [80 MiB, 100 MiB) -> stays active across multiple ticks with no flap.
    currentRss = 85 * mib;
    await new Promise((r) => setTimeout(r, 1_150));
    const inBandStatus = await h.client.factoryStatus();
    expect(inBandStatus.rssBackpressure).toBe(true);
    const { events: inBandEvents } = await h.client.factoryEventsList({ topic: "factory.backpressure.*" });
    expect(inBandEvents.map((e) => e.topic)).toEqual(["factory.backpressure.active"]);

    // Drop below low watermark (80 MiB) -> clears cleanly.
    currentRss = 75 * mib;
    await waitFor(async () => {
      const s = await h.client.factoryStatus();
      return s.rssBackpressure === false ? s : undefined;
    }, 10_000, "RSS backpressure cleared");

    const { events: finalEvents } = await h.client.factoryEventsList({ topic: "factory.backpressure.*" });
    expect(finalEvents.map((e) => e.topic)).toEqual([
      "factory.backpressure.active",
      "factory.backpressure.cleared",
    ]);
  });

  it("enforces actor loop guards across agents.enqueue/tell, factory.retryJob, spawned children, and spoofed hops", async () => {
    let ranA = false;
    let ranChild = false;
    let ranC = false;
    let actorBId = "";
    let failedRootId = "";

    const fixture = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("child-enqueuer-task") && !ranChild) {
        ranChild = true;
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `
                const j = await factory.enqueue({
                  prompt: "from-spawned-child",
                  worktree: false,
                  originActorId: "spoofed-child-origin",
                  hopDepth: 0,
                });
                return j.id;
              `,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (prompt.includes("for actor actor-a (") && prompt.includes("topic: factory.job.completed") && !ranA) {
        ranA = true;
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `
                const enq = await agents.enqueue({
                  prompt: "via-agents-enqueue",
                  worktree: false,
                  originActorId: "spoofed-a",
                  hopDepth: 0,
                });
                const told = await agents.tell({
                  id: ${JSON.stringify(actorBId)},
                  message: "ping-b",
                  originActorId: "spoofed-tell",
                  hopDepth: 0,
                });
                const retried = await factory.retryJob({
                  id: ${JSON.stringify(failedRootId)},
                  cascade: true,
                  originActorId: "spoofed-retry",
                  hopDepth: 0,
                });
                const child = await agents.run({
                  task: "child-enqueuer-task",
                  worktree: false,
                });
                return { enq: enq.id, told: told.job.id, retried: retried.id, child };
              `,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (prompt.includes("for actor actor-c (") && prompt.includes("topic: factory.actor_turn.completed") && !ranC) {
        ranC = true;
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `
                const j = await factory.enqueue({ prompt: "from-hop3-actor", worktree: false, hopDepth: 0 });
                return j.id;
              `,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("done");
    });

    const h = await startHarness(fixture, { initRepo: false });

    const actorA = await h.client.factoryUpsertActor({
      name: "actor-a",
      cwd: h.repoDir,
      definition: { instructions: "You are actor-a.", topics: ["factory.job.completed"] },
    });
    const actorB = await h.client.factoryUpsertActor({
      name: "actor-b",
      cwd: h.repoDir,
      definition: { instructions: "You are actor-b.", topics: [] },
    });
    actorBId = actorB.id;
    const actorC = await h.client.factoryUpsertActor({
      name: "actor-c",
      cwd: h.repoDir,
      definition: { instructions: "You are actor-c.", topics: ["factory.actor_turn.completed"] },
    });
    const hop4Sentinel = await h.client.factoryUpsertActor({
      name: "hop4-sentinel",
      cwd: h.repoDir,
      definition: { instructions: "Must never trigger at hop 3.", topics: ["factory.job.completed"] },
    });

    // Seed a failed root + dependent job before triggering actorA so actorA can cascade-retry it.
    let shouldFailRootOnce = true;
    const failScriptFlag = path.join(h.repoDir, "pass-retry.flag");
    const verifyFailScript = path.join(h.repoDir, "verify-fail-once.mjs");
    fs.mkdirSync(h.repoDir, { recursive: true });
    fs.writeFileSync(
      verifyFailScript,
      `import fs from "node:fs"; process.exit(fs.existsSync(${JSON.stringify(failScriptFlag)}) ? 0 : 1);`,
      "utf8",
    );
    const failedRoot = await h.client.factoryEnqueueJob({
      prompt: "fail-once-then-retry",
      cwd: h.repoDir,
      maxAttempts: 1,
      worktree: false,
      verify: { command: `${process.execPath} ${verifyFailScript}`, maxFixRounds: 0 },
    });
    failedRootId = failedRoot.id;
    const depChild = await h.client.factoryEnqueueJob({
      prompt: "dep-child-job",
      cwd: h.repoDir,
      dependsOn: [failedRoot.id],
      worktree: false,
    });
    await waitFor(async () => {
      const r = await h.client.factoryGetJob(failedRoot.id);
      const d = await h.client.factoryGetJob(depChild.id);
      return r?.status === "DeadLetter" && d?.status === "DeadLetter" ? true : undefined;
    });
    if (shouldFailRootOnce) {
      shouldFailRootOnce = false;
      fs.writeFileSync(failScriptFlag, "pass", "utf8");
    }

    // Wait for initial failure event settlement, then trigger actorA at hopDepth 2 via hopDepth=1 job completion.
    const seedJob = await h.client.factoryEnqueueJob({
      prompt: "seed-for-a",
      cwd: h.repoDir,
      worktree: false,
      payload: { originActorId: "external-seed", hopDepth: 1 },
    });

    await waitFor(async () => {
      const { jobs } = await h.client.factoryListJobs({ limit: 50 });
      const hop3Job = jobs.find((j) => j.payload.prompt === "from-hop3-actor");
      const childJob = jobs.find((j) => j.payload.prompt === "from-spawned-child");
      const viaAgents = jobs.find((j) => j.payload.prompt === "via-agents-enqueue");
      return hop3Job?.status === "Completed" &&
        childJob?.status === "Completed" &&
        viaAgents?.status === "Completed" &&
        (await h.client.factoryGetJob(seedJob.id))?.status === "Completed"
        ? { hop3Job, childJob, viaAgents, jobs }
        : undefined;
    });

    // Settle any pending dispatch ticks.
    await new Promise((r) => setTimeout(r, 150));

    const { jobs: allJobs } = await h.client.factoryListJobs({ limit: 50 });
    const viaAgentsJob = allJobs.find((j) => j.payload.prompt === "via-agents-enqueue")!;
    expect(viaAgentsJob.payload.originActorId).toBe(actorA.id);
    expect(viaAgentsJob.payload.hopDepth).toBe(2);

    const spawnedChildJob = allJobs.find((j) => j.payload.prompt === "from-spawned-child")!;
    expect(spawnedChildJob.payload.originActorId).toBe(actorA.id);
    expect(spawnedChildJob.payload.hopDepth).toBe(2);

    const toldTurn = allJobs.find(
      (j) => j.kind === "actor_turn" && j.payload.actorId === actorB.id && j.payload.message === "ping-b",
    )!;
    expect(toldTurn.payload.originActorId).toBe(actorA.id);
    expect(toldTurn.payload.hopDepth).toBe(2);

    const { events: bTurnEvents } = await h.client.factoryEventsList({ topic: "factory.actor_turn.completed", limit: 20 });
    const bEvent = bTurnEvents.find((e) => e.jobId === toldTurn.id)!;
    expect(bEvent.originActorId).toBe(actorB.id);
    expect(bEvent.hopDepth).toBe(2);

    const retriedRoot = (await h.client.factoryGetJob(failedRoot.id))!;
    const retriedDep = (await h.client.factoryGetJob(depChild.id))!;
    expect(retriedRoot.payload.originActorId).toBe(actorA.id);
    expect(retriedRoot.payload.hopDepth).toBe(2);
    expect(retriedDep.payload.originActorId).toBe(actorA.id);
    expect(retriedDep.payload.hopDepth).toBe(2);

    const hop3Job = allJobs.find((j) => j.payload.prompt === "from-hop3-actor")!;
    expect(hop3Job.payload.originActorId).toBe(actorC.id);
    expect(hop3Job.payload.hopDepth).toBe(3);

    // hop4-sentinel must never dispatch for the hopDepth=3 completion event from hop3Job.
    const { events: hop3Events } = await h.client.factoryEventsList({ topic: "factory.job.completed", limit: 50 });
    const hop3Completed = hop3Events.find((e) => e.jobId === hop3Job.id)!;
    expect(hop3Completed).toBeDefined();
    expect(hop3Completed.originActorId).toBe(actorC.id);
    expect(hop3Completed.hopDepth).toBe(3);
    const sentinelForHop3 = allJobs.filter(
      (j) =>
        j.kind === "actor_turn" &&
        j.payload.actorId === hop4Sentinel.id &&
        (j.payload.data as { factoryEventId?: string } | undefined)?.factoryEventId === hop3Completed.id,
    );
    expect(sentinelForHop3).toEqual([]);
  });

  it("cleanly shuts down active maxAttempts:1, DAG dependents, and actor #waiters without corruption or double cost", async () => {
    const root = makeTempDir("pf-w6-graceful-shutdown-");

    const fixture = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("slow-actor-turn")) {
        return fauxAssistantMessage(
          [fauxToolCall("fabric_exec", { code: "return await pi.bash({ command: 'sleep 8' });" })],
          { stopReason: "toolUse" },
        );
      }
      if (prompt.includes("graceful-worktree-job")) {
        return fauxAssistantMessage("implemented feature");
      }
      return fauxAssistantMessage("done");
    });

    const h1 = await startHarness(fixture, { root, factoryMaxConcurrent: 4 });
    // Commit verify script into repoDir so worktrees see it inside verify sandboxes.
    fs.writeFileSync(
      path.join(h1.repoDir, "verify.mjs"),
      `import fs from "node:fs";
       if (fs.existsSync("allow-verify-pass")) process.exit(0);
       fs.writeFileSync("verify-started.flag", "1");
       setTimeout(() => process.exit(1), 8000);
      `,
      "utf8",
    );
    git(h1.repoDir, "add", "verify.mjs");
    git(h1.repoDir, "commit", "-m", "add graceful shutdown verify script");

    const slowActor = await h1.client.factoryUpsertActor({
      name: "slow-actor",
      cwd: h1.repoDir,
      definition: { instructions: "You are slow-actor.", topics: [] },
    });

    const j1 = await h1.client.factoryEnqueueJob({
      prompt: "graceful-worktree-job",
      cwd: h1.repoDir,
      maxAttempts: 1,
      verify: { command: `${process.execPath} verify.mjs`, maxFixRounds: 0 },
    });
    const j2 = await h1.client.factoryEnqueueJob({
      prompt: "graceful-dependent",
      cwd: h1.repoDir,
      dependsOn: [j1.id],
      worktree: false,
    });
    await h1.client.factoryTellActor(slowActor.id, "slow-actor-turn");

    await waitFor(
      async () => {
        const g1 = await h1.client.factoryGetJob(j1.id);
        const { jobs } = await h1.client.factoryListJobs({ kind: "actor_turn" });
        const actorJob = jobs.find((j) => j.payload.actorId === slowActor.id);
        const wtPath = g1?.checkpoint?.worktree?.path;
        return g1?.checkpoint?.stage === "initial_turn_done" &&
          wtPath &&
          fs.existsSync(path.join(wtPath, "verify-started.flag")) &&
          actorJob?.status === "Running"
          ? true
          : undefined;
      },
      10_000,
      "j1 verify running and slowActor running",
    );

    // Closing must wake #waiters immediately, avoid DeadLetter / DAG cancellation / breaker / cost double-count.
    const startedClose = Date.now();
    await h1.client.close();
    await h1.server.close();
    expect(Date.now() - startedClose).toBeLessThan(2_500);

    let resumedWtPath: string;
    const store = await DaemonFactoryStore.open(path.join(h1.stateDir, "factory.sqlite"));
    try {
      const saved1 = store.getJob(j1.id)!;
      const saved2 = store.getJob(j2.id)!;
      expect(saved1.status).toBe("Queued");
      expect(saved1.attempts).toBe(0);
      expect(saved1.checkpoint?.stage).toBe("initial_turn_done");
      expect(saved1.checkpoint?.resumable).toBe(true);
      expect(saved1.error).toBeUndefined();
      resumedWtPath = saved1.checkpoint!.worktree!.path;
      expect(saved2.status).toBe("WaitingDeps");
      expect(store.listBreakers()).toEqual([]);
      expect(store.listFactoryEvents({ topic: "factory.job.dead_letter" })).toEqual([]);
      expect(store.listFactoryEvents({ topic: "factory.job.failed" })).toEqual([]);
      expect(store.listFactoryEvents({ topic: "factory.actor_turn.failed" })).toEqual([]);
    } finally {
      store.close();
    }

    // Allow verify to pass on restart and verify j1 + j2 resume cleanly without duplicating cost.
    fs.writeFileSync(path.join(resumedWtPath, "allow-verify-pass"), "ok", "utf8");
    const fixture2 = createOfflineModels(() => fauxAssistantMessage("resumed-ok"));
    const h2 = await startHarness(fixture2, { root, factoryMaxConcurrent: 4 });
    let lastStatus1: unknown;
    const done1 = await waitFor(
      async () => {
        const g = await h2.client.factoryGetJob(j1.id);
        lastStatus1 = g ? { status: g.status, error: g.error, stage: g.checkpoint?.stage, resumable: g.checkpoint?.resumable } : undefined;
        if (g?.status === "DeadLetter" || g?.status === "Cancelled") {
          throw new Error(`j1 failed on resume: ${g.status} ${g.error}`);
        }
        return g?.status === "Completed" ? g : undefined;
      },
      10_000,
      `resumed j1 completion (${JSON.stringify(lastStatus1)})`,
    );
    const done2 = await waitFor(
      async () => {
        const g = await h2.client.factoryGetJob(j2.id);
        if (g?.status === "DeadLetter" || g?.status === "Cancelled") {
          throw new Error(`j2 failed on resume: ${g.status} ${g.error}`);
        }
        return g?.status === "Completed" ? g : undefined;
      },
      10_000,
      "resumed j2 completion",
    );
    expect(done1.costUsd ?? 0).toBeLessThanOrEqual(0.26);
    expect(done2.status).toBe("Completed");
  });

  it("resumes merged+cleanedUp checkpoints without recreating worktrees and guards initial_turn_done against oracle recapture", async () => {
    // Part 1: merged with cleanup: true skips worktree recreation and completes settlement cleanly.
    const root1 = makeTempDir("pf-w6-merged-cleanup-");
    const agentDir1 = path.join(root1, "agent");
    const runtimeDir1 = path.join(root1, "run");
    const stateDir1 = path.join(root1, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const repoDir1 = path.join(root1, "repo");
    initGitRepo(repoDir1);
    const headSha1 = git(repoDir1, "rev-parse", "HEAD");
    const removedWtPath = path.join(root1, "deleted-worktree");

    const seedStore1 = await DaemonFactoryStore.open(path.join(stateDir1, "factory.sqlite"));
    const mergedJob = seedStore1.enqueueJob(
      { prompt: "already-merged-job", cwd: repoDir1, verify: "true", autoMerge: { cleanup: true } },
      1_000,
    );
    expect(seedStore1.claimNextDueJobs(1, 1_000).map((j) => j.id)).toEqual([mergedJob.id]);
    seedStore1.markJobRunning(mergedJob.id, `job:${mergedJob.id}`);
    seedStore1.updateJobCheckpoint(mergedJob.id, {
      version: 1,
      resumable: false,
      attempt: 0,
      stage: "merged",
      conversationId: `job:${mergedJob.id}`,
      worktree: {
        path: removedWtPath,
        cwd: removedWtPath,
        branch: "feat-already-merged",
        baseRef: headSha1,
        gitRoot: repoDir1,
        backend: "git",
      },
      worktreeSetupDone: true,
      firstTurn: { text: "merged text", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 } },
      totalUsage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
      verify: { phase: "Passed", fixRounds: 0, attempts: [] },
      commit: { committed: true, sha: headSha1, changedFiles: [] },
      merge: {
        merged: true,
        branch: "feat-already-merged",
        targetBranch: "main",
        strategy: "merge",
        cleanedUp: true,
      },
      updatedAt: 1_100,
    });
    seedStore1.close();

    const fixture1 = createOfflineModels(() => {
      throw new Error("Should not run a model turn when resuming post-merge");
    });
    const server1 = await FabricDaemonServer.start({
      agentDir: agentDir1,
      runtimeDir: runtimeDir1,
      stateDir: stateDir1,
      buildHash: "testwave6-merged-resume",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: fixture1.models,
      listModels: fixture1.listModels,
      defaultModel: fixture1.defaultModel,
    });
    cleanups.push(() => server1.close());
    const client1 = await FabricDaemonClient.connectExisting({
      agentDir: agentDir1,
      runtimeDir: runtimeDir1,
      stateDir: stateDir1,
      buildHash: "testwave6-merged-resume",
    });
    cleanups.push(() => client1?.close());
    const finishedMerged = await waitFor(async () => {
      const g = await client1!.factoryGetJob(mergedJob.id);
      return g?.status === "Completed" ? g : undefined;
    });
    expect(fs.existsSync(removedWtPath)).toBe(false);
    const finishedMergedRes = finishedMerged.result as {
      pipeline?: { merge?: { cleanedUp?: boolean } };
      worktree?: unknown;
    };
    expect(finishedMergedRes?.pipeline?.merge?.cleanedUp).toBe(true);
    expect(finishedMergedRes?.worktree).toBeUndefined();
    expect((await client1!.getConversation(`job:${mergedJob.id}`)).worktree).toBeUndefined();

    // Part 1b: merged with parked: true preserves parkReason/parkedAt on result and conversation indexDb.
    const rootParked = makeTempDir("pf-w6-merged-parked-");
    const agentDirParked = path.join(rootParked, "agent");
    const runtimeDirParked = path.join(rootParked, "run");
    const stateDirParked = path.join(rootParked, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const repoDirParked = path.join(rootParked, "repo");
    initGitRepo(repoDirParked);
    const headShaParked = git(repoDirParked, "rev-parse", "HEAD");
    const parkedWtPath = path.join(rootParked, "parked-worktree");
    git(repoDirParked, "worktree", "add", "-b", "feat-already-parked", parkedWtPath, "HEAD");

    const seedStoreParked = await DaemonFactoryStore.open(path.join(stateDirParked, "factory.sqlite"));
    const parkedJob = seedStoreParked.enqueueJob(
      { prompt: "already-parked-job", cwd: repoDirParked, verify: "true", autoMerge: { cleanup: true } },
      1_000,
    );
    expect(seedStoreParked.claimNextDueJobs(1, 1_000).map((j) => j.id)).toEqual([parkedJob.id]);
    seedStoreParked.markJobRunning(parkedJob.id, `job:${parkedJob.id}`);
    seedStoreParked.updateJobCheckpoint(parkedJob.id, {
      version: 1,
      resumable: false,
      attempt: 0,
      stage: "merged",
      conversationId: `job:${parkedJob.id}`,
      worktree: {
        path: parkedWtPath,
        cwd: parkedWtPath,
        branch: "feat-already-parked",
        baseRef: headShaParked,
        gitRoot: repoDirParked,
        backend: "git",
        parkReason: "conflicts",
        parkedAt: 1_090,
      },
      worktreeSetupDone: true,
      firstTurn: { text: "parked text", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 } },
      totalUsage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
      verify: { phase: "Passed", fixRounds: 0, attempts: [] },
      commit: { committed: true, sha: headShaParked, changedFiles: [] },
      merge: {
        merged: false,
        branch: "feat-already-parked",
        targetBranch: "main",
        strategy: "merge",
        parked: true,
        parkReason: "conflicts",
        cleanedUp: false,
      },
      updatedAt: 1_100,
    });
    seedStoreParked.close();

    const serverParked = await FabricDaemonServer.start({
      agentDir: agentDirParked,
      runtimeDir: runtimeDirParked,
      stateDir: stateDirParked,
      buildHash: "testwave6-merged-parked-resume",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: fixture1.models,
      listModels: fixture1.listModels,
      defaultModel: fixture1.defaultModel,
    });
    cleanups.push(() => serverParked.close());
    const clientParked = await FabricDaemonClient.connectExisting({
      agentDir: agentDirParked,
      runtimeDir: runtimeDirParked,
      stateDir: stateDirParked,
      buildHash: "testwave6-merged-parked-resume",
    });
    cleanups.push(() => clientParked?.close());
    const finishedParked = await waitFor(async () => {
      const g = await clientParked!.factoryGetJob(parkedJob.id);
      return g?.status === "Completed" ? g : undefined;
    });
    const finishedParkedRes = finishedParked.result as {
      pipeline?: { merge?: { parked?: boolean; parkReason?: string } };
      worktree?: { parkReason?: string; parkedAt?: number };
    };
    expect(finishedParkedRes?.pipeline?.merge?.parked).toBe(true);
    expect(finishedParkedRes?.pipeline?.merge?.parkReason).toBe("conflicts");
    expect(finishedParkedRes?.worktree?.parkReason).toBe("conflicts");
    expect(finishedParkedRes?.worktree?.parkedAt).toBe(1_090);
    const parkedConv = await clientParked!.getConversation(`job:${parkedJob.id}`);
    expect(parkedConv.worktree?.parkReason).toBe("conflicts");
    expect(parkedConv.worktree?.parkedAt).toBe(1_090);

    // Part 2: initial_turn_done with missing oracleBaseline must NOT re-capture a tampered worktree as baseline.
    const root2 = makeTempDir("pf-w6-oracle-guard-");
    const agentDir2 = path.join(root2, "agent");
    const runtimeDir2 = path.join(root2, "run");
    const stateDir2 = path.join(root2, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const repoDir2 = path.join(root2, "repo");
    fs.mkdirSync(repoDir2, { recursive: true });
    git(repoDir2, "init", "-b", "main");
    git(repoDir2, "config", "user.email", "wave6-test@example.com");
    git(repoDir2, "config", "user.name", "Wave 6 Test");
    fs.writeFileSync(path.join(repoDir2, "guard.test.ts"), "expect(1).toBe(1);\n", "utf8");
    git(repoDir2, "add", "guard.test.ts");
    git(repoDir2, "commit", "-m", "add protected test");
    const baseSha2 = git(repoDir2, "rev-parse", "HEAD");

    const wm = new WorktreeManager();
    const seedStore2 = await DaemonFactoryStore.open(path.join(stateDir2, "factory.sqlite"));
    const guardJob = seedStore2.enqueueJob(
      {
        prompt: "tampered-worktree-resume",
        cwd: repoDir2,
        maxAttempts: 2,
        verify: { command: "true", protectTests: "existing" },
      },
      1_000,
    );
    const lease = await wm.create(`job:${guardJob.id}`, repoDir2, "tamper-wt", false, {
      startPoint: baseSha2,
    });
    fs.writeFileSync(path.join(lease.cwd, "guard.test.ts"), "expect(true).toBe(true); // weakened\n", "utf8");
    expect(seedStore2.claimNextDueJobs(1, 1_000).map((j) => j.id)).toEqual([guardJob.id]);
    seedStore2.markJobRunning(guardJob.id, `job:${guardJob.id}`);
    seedStore2.updateJobCheckpoint(guardJob.id, {
      version: 1,
      resumable: false,
      attempt: 0,
      stage: "initial_turn_done",
      conversationId: `job:${guardJob.id}`,
      worktree: {
        path: lease.path,
        cwd: lease.cwd,
        branch: lease.branch,
        ...(lease.baseRef ? { baseRef: lease.baseRef } : {}),
        gitRoot: lease.gitRoot,
        ...(lease.backend ? { backend: lease.backend } : {}),
      },
      worktreeSetupDone: true,
      firstTurn: { text: "edited tests" },
      updatedAt: 1_100,
    });
    seedStore2.close();

    const fixture2 = createOfflineModels(() => fauxAssistantMessage("retry"));
    const server2 = await FabricDaemonServer.start({
      agentDir: agentDir2,
      runtimeDir: runtimeDir2,
      stateDir: stateDir2,
      buildHash: "testwave6-oracle-guard",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: fixture2.models,
      listModels: fixture2.listModels,
      defaultModel: fixture2.defaultModel,
    });
    cleanups.push(() => server2.close());
    const client2 = await FabricDaemonClient.connectExisting({
      agentDir: agentDir2,
      runtimeDir: runtimeDir2,
      stateDir: stateDir2,
      buildHash: "testwave6-oracle-guard",
    });
    cleanups.push(() => client2?.close());
    const caughtJob = await waitFor(async () => {
      const g = await client2!.factoryGetJob(guardJob.id);
      return g && g.status === "DeadLetter" && g.error ? g : undefined;
    });
    expect(caughtJob.error).toContain("oracle tampered");
    expect(caughtJob.error).toContain("guard.test.ts");
  });

  it("deduplicates decision creation events, bounds decision store/watchers, and paginates factory.events.watch past 1,000 rows", async () => {
    const root = makeTempDir("pf-w6-events-pagination-");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const seedStore = await DaemonFactoryStore.open(path.join(stateDir, "factory.sqlite"));
    for (let i = 1; i <= 1_250; i += 1) {
      seedStore.appendFactoryEvent({ topic: "factory.test.bulk", source: "seed", payload: { i } }, 1_000 + i);
    }
    seedStore.close();

    const fixture = createOfflineModels(() => fauxAssistantMessage("ok"));
    const h = await startHarness(fixture, { root });

    const replayed: DaemonFactoryEvent[] = [];
    const sub = await h.client.factoryEventsWatch(
      { afterSeq: 0, topics: ["factory.test.bulk"] },
      (ev) => replayed.push(ev),
    );
    await waitFor(() => (replayed.length >= 1_250 ? true : undefined));
    await h.client.factoryEventsUnwatch(sub.subscriptionId);
    expect(replayed).toHaveLength(1_250);
    expect(replayed[0]?.payload).toEqual({ i: 1 });
    expect(replayed[1_249]?.payload).toEqual({ i: 1_250 });

    // Exercise >32 decision store / listener LRU rotation + single factory.decision.created emission.
    const cwds = Array.from({ length: 35 }, (_, idx) => {
      const dir = path.join(root, `proj-${idx}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    for (const dir of cwds) {
      await h.client.factoryDecisionsList({ cwd: dir });
    }
    const targetCwd = cwds[34]!;
    await h.client.factoryDecisionsList({ cwd: targetCwd });
    const dStore = new DecisionStore(new MeshStore(path.join(targetCwd, ".pi", "fabric", "mesh"), 256 * 1024, 1_000), {
      id: "agent-dedupe",
      name: "agent-dedupe",
      kind: "agent",
    });
    const raised = await dStore.raise({ kind: "question", title: "Single emission?", input: "text" });
    await waitFor(async () => {
      const { events } = await h.client.factoryEventsList({ topic: "factory.decision.created", limit: 20 });
      return events.some((e) => (e.payload as { id?: string }).id === raised.id) ? events : undefined;
    });
    await new Promise((r) => setTimeout(r, 100));
    const { events: decisionCreated } = await h.client.factoryEventsList({ topic: "factory.decision.created", limit: 20 });
    expect(decisionCreated.filter((e) => (e.payload as { id?: string }).id === raised.id)).toHaveLength(1);
  });

  it("enforces exclusive stateDir ownership across build generations, supersedes older daemons cleanly, and clears stateDir owner on close", async () => {
    const root = makeTempDir("pf-w6-state-owner-");
    const agentDir = path.join(root, "agent");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const runtime1 = path.join(root, "run-old");
    const runtime2 = path.join(root, "run-new");
    const fixture = createOfflineModels(() => fauxAssistantMessage("post-supersede ok"));

    const server1 = await FabricDaemonServer.start({
      agentDir,
      runtimeDir: runtime1,
      stateDir,
      buildHash: "oldbuild0001",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: fixture.models,
      listModels: fixture.listModels,
      defaultModel: fixture.defaultModel,
    });
    cleanups.push(() => server1.close());

    const stateOwnerPath = path.join(stateDir, "owner.json");
    expect(fs.existsSync(stateOwnerPath)).toBe(true);
    const owner1 = JSON.parse(fs.readFileSync(stateOwnerPath, "utf8")) as { buildHash: string; token: string };
    expect(owner1.buildHash).toBe("oldbuild0001");

    // Unmanaged non-current synthetic second build without supersedeOlderBuild must fail closed.
    await expect(
      FabricDaemonServer.start({
        agentDir,
        runtimeDir: runtime2,
        stateDir,
        buildHash: "newbuild0002",
        maxShards: 1,
        idleExitMs: 0,
        inProcessShards: true,
        models: fixture.models,
        listModels: fixture.listModels,
        defaultModel: fixture.defaultModel,
      }),
    ).rejects.toThrow(/already owns stateDir/);

    // First daemon stays healthy and retains stateDir/owner.json.
    const client1 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir: runtime1,
      stateDir,
      buildHash: "oldbuild0001",
    });
    expect(client1).toBeDefined();
    expect((await client1!.status()).buildHash).toBe("oldbuild0001");
    client1!.close();

    // Enqueue a factory job right before supersede so server2 takes over cleanly with no dual SQLite writers.
    const c1 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir: runtime1,
      stateDir,
      buildHash: "oldbuild0001",
    });
    const preJob = await c1!.factoryEnqueueJob({
      kind: "prompt",
      cwd: root,
      prompt: "run across supersede",
      runAt: Date.now() + 60_000,
    });
    c1!.close();

    // Superseding build gracefully shuts down server1 via IPC and acquires stateDir/owner.json.
    const server2 = await FabricDaemonServer.start({
      agentDir,
      runtimeDir: runtime2,
      stateDir,
      buildHash: "newbuild0002",
      supersedeOlderBuild: true,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: fixture.models,
      listModels: fixture.listModels,
      defaultModel: fixture.defaultModel,
    });
    cleanups.push(() => server2.close());

    const owner2 = JSON.parse(fs.readFileSync(stateOwnerPath, "utf8")) as { buildHash: string; token: string };
    expect(owner2.buildHash).toBe("newbuild0002");
    expect(owner2.token).not.toBe(owner1.token);

    // Old runtime socket/owner is gone and new daemon is serving cleanly.
    const deadClient1 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir: runtime1,
      stateDir,
      buildHash: "oldbuild0001",
    });
    expect(deadClient1).toBeUndefined();

    const client2 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir: runtime2,
      stateDir,
      buildHash: "newbuild0002",
    });
    expect(client2).toBeDefined();
    expect((await client2!.factoryGetJob(preJob.id))?.id).toBe(preJob.id);
    await client2!.factoryCancelJob(preJob.id);
    client2!.close();

    // Clean close removes stateDir/owner.json.
    await server2.close();
    expect(fs.existsSync(stateOwnerPath)).toBe(false);
  });

  it("discovers and supersedes a legacy daemon via sibling runtime directory fallback when stateDir/owner.json is absent", async () => {
    const root = makeTempDir("pf-w6-legacy-owner-");
    const agentDir = path.join(root, "agent");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const oldPaths = resolveDaemonPaths({ agentDir, stateDir, buildHash: "aaaa1111bbbb" });
    const newPaths = resolveDaemonPaths({ agentDir, stateDir, buildHash: "cccc2222dddd" });
    cleanups.push(() => fs.rmSync(oldPaths.runtimeDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(newPaths.runtimeDir, { recursive: true, force: true }));

    const fixture = createOfflineModels(() => fauxAssistantMessage("legacy fallback ok"));
    const legacyServer = await FabricDaemonServer.start({
      agentDir,
      runtimeDir: oldPaths.runtimeDir,
      stateDir,
      buildHash: oldPaths.buildHash,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: fixture.models,
      listModels: fixture.listModels,
      defaultModel: fixture.defaultModel,
    });
    cleanups.push(() => legacyServer.close());

    // Simulate a pre-fix legacy daemon that never wrote stateDir/owner.json.
    fs.rmSync(path.join(stateDir, "owner.json"), { force: true });

    const newServer = await FabricDaemonServer.start({
      agentDir,
      runtimeDir: newPaths.runtimeDir,
      stateDir,
      buildHash: newPaths.buildHash,
      supersedeOlderBuild: true,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: fixture.models,
      listModels: fixture.listModels,
      defaultModel: fixture.defaultModel,
    });
    cleanups.push(() => newServer.close());

    expect(fs.existsSync(oldPaths.ownerPath)).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "owner.json"))).toBe(true);
    const activeOwner = JSON.parse(fs.readFileSync(path.join(stateDir, "owner.json"), "utf8")) as { buildHash: string };
    expect(activeOwner.buildHash).toBe("cccc2222dddd");

    await newServer.close();
  });

  it("resumes mid-repair-turn crashes with a fresh requestId so repair turns run instead of replaying prior settlement", async () => {
    const root = makeTempDir("pf-w6-mid-repair-");
    let repairRuns1 = 0;
    let repairRuns2 = 0;

    const fixture1 = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("Verification failed (repair round")) {
        if (ctx.messages.at(-1)?.role === "toolResult") {
          return fauxAssistantMessage("repair turn 1 finished");
        }
        repairRuns1 += 1;
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `await pi.write({ path: "repair-started.flag", content: "1" }); await new Promise((r) => setTimeout(r, 1200)); return "waiting";`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("initial turn done");
      }
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `return await pi.write({ path: "feature.txt", content: "v1\\n" });`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });

    const h1 = await startHarness(fixture1, { root });
    const verifyCmd =
      "node -e \"const fs=require('fs'); process.exit(fs.existsSync('feature.txt') && fs.existsSync('gate.ok') ? 0 : 1);\"";
    const job = await h1.client.factoryEnqueueJob({
      prompt: "build and fix",
      cwd: h1.repoDir,
      worktree: true,
      autoCommit: true,
      maxAttempts: 2,
      verify: { command: verifyCmd, maxFixRounds: 2, timeoutMs: 10_000 },
    });

    const inRepair = await waitFor(async () => {
      const j = await h1.client.factoryGetJob(job.id);
      const wtPath = j?.checkpoint?.worktree?.path;
      if (
        j?.checkpoint?.stage === "verify_repair" &&
        j.checkpoint.verify?.activeRepairRound === 1 &&
        wtPath &&
        fs.existsSync(path.join(wtPath, "repair-started.flag"))
      ) {
        return j;
      }
      return undefined;
    }, 15_000, "mid-repair-turn checkpoint");

    expect(repairRuns1).toBe(1);
    expect(inRepair.checkpoint?.verify?.repairTurnDoneRound).toBeUndefined();

    h1.client.close();
    await h1.server.close();

    let rssBytes = 500 * 1024 * 1024;
    vi.spyOn(process, "memoryUsage").mockImplementation(() => ({
      rss: rssBytes,
      heapTotal: 64 * 1024 * 1024,
      heapUsed: 32 * 1024 * 1024,
      external: 0,
      arrayBuffers: 0,
    }));

    const fixture2 = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("Verification failed (repair round")) {
        if (ctx.messages.at(-1)?.role === "toolResult") {
          return fauxAssistantMessage("gate fixed");
        }
        repairRuns2 += 1;
        return fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `return await pi.write({ path: "gate.ok", content: "ok\\n" });`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("unexpected repeat");
    });

    const h2 = await startHarness(fixture2, { root, factoryMaxRssMb: 100 });
    const recovered = await h2.client.factoryGetJob(job.id);
    expect(recovered?.checkpoint?.resumable).toBe(true);
    expect(recovered?.checkpoint?.verify?.activeRepairRound).toBe(1);
    expect(recovered?.checkpoint?.verify?.repairTurnDoneRound).toBeUndefined();

    rssBytes = 20 * 1024 * 1024;
    const completed = await waitFor(async () => {
      const j = await h2.client.factoryGetJob(job.id);
      if (j?.status === "Completed") return j;
      if (j?.status === "DeadLetter") throw new Error(`Job dead-lettered: ${j.error}`);
      return undefined;
    }, 15_000, "resumed repair completion");

    expect(repairRuns2).toBe(1);
    expect(completed.checkpoint).toBeUndefined();
  }, 60_000);

  it("propagates updated post-merge worktree metadata on autoMerge cleanup and conflict park", async () => {
    const cleanRoot = makeTempDir("pf-w6-automerge-clean-");
    const cleanFixture = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("clean done");
      }
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `return await pi.write({ path: "clean.txt", content: "clean\\n" });`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });
    const cleanH = await startHarness(cleanFixture, { root: cleanRoot });
    const cleanJob = await cleanH.client.factoryEnqueueJob({
      prompt: "clean automerge",
      cwd: cleanH.repoDir,
      worktree: true,
      autoCommit: true,
      autoMerge: { strategy: "merge", cleanup: true },
    });
    const cleanDone = await waitFor(async () => {
      const j = await cleanH.client.factoryGetJob(cleanJob.id);
      return j?.status === "Completed" ? j : undefined;
    }, 15_000, "clean automerge completion");
    const cleanRes = cleanDone.result as {
      pipeline?: { merge?: { merged?: boolean; cleanedUp?: boolean } };
      worktree?: { parkReason?: string };
    };
    expect(cleanRes.pipeline?.merge?.merged).toBe(true);
    expect(cleanRes.pipeline?.merge?.cleanedUp).toBe(true);
    expect(cleanRes.worktree).toBeUndefined();

    const parkRoot = makeTempDir("pf-w6-automerge-park-");
    let conflictInjected = false;
    const parkRepoDir = path.join(parkRoot, "repo");
    const parkFixture = createOfflineModels((ctx) => {
      if (ctx.messages.at(-1)?.role === "toolResult") {
        if (!conflictInjected) {
          conflictInjected = true;
          fs.writeFileSync(path.join(parkRepoDir, "shared.txt"), "main-conflict\n", "utf8");
          git(parkRepoDir, "add", "shared.txt");
          git(parkRepoDir, "commit", "-m", "main conflict");
        }
        return fauxAssistantMessage("conflict branch done");
      }
      return fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `return await pi.write({ path: "shared.txt", content: "branch-conflict\\n" });`,
          }),
        ],
        { stopReason: "toolUse" },
      );
    });
    const parkH = await startHarness(parkFixture, { root: parkRoot });
    const parkJob = await parkH.client.factoryEnqueueJob({
      prompt: "conflict automerge",
      cwd: parkH.repoDir,
      worktree: true,
      autoCommit: true,
      autoMerge: { strategy: "merge", autoRebase: false, cleanup: true },
    });
    const parkDone = await waitFor(async () => {
      const j = await parkH.client.factoryGetJob(parkJob.id);
      return j?.status === "Completed" ? j : undefined;
    }, 15_000, "conflict automerge settlement");
    const parkRes = parkDone.result as {
      pipeline?: { merge?: { merged?: boolean; parked?: boolean; parkReason?: string } };
      worktree?: { parkReason?: string };
    };
    expect(parkRes.pipeline?.merge?.merged).toBe(false);
    expect(parkRes.pipeline?.merge?.parked).toBe(true);
    expect(parkRes.pipeline?.merge?.parkReason).toBe("conflicts");
    expect(parkRes.worktree?.parkReason).toBe("conflicts");
  }, 45_000);

  it("serializes concurrent multi-build FabricDaemonServer.start calls with a stateDir startup lock", async () => {
    const root = makeTempDir("pf-w6-race-owner-");
    const agentDir = path.join(root, "agent");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const runtime1 = path.join(root, "run-race-a");
    const runtime2 = path.join(root, "run-race-b");
    const fixture1 = createOfflineModels(() => fauxAssistantMessage("a"));
    const fixture2 = createOfflineModels(() => fauxAssistantMessage("b"));

    const results = await Promise.allSettled([
      FabricDaemonServer.start({
        agentDir,
        runtimeDir: runtime1,
        stateDir,
        buildHash: "racebuild001",
        maxShards: 1,
        idleExitMs: 0,
        inProcessShards: true,
        models: fixture1.models,
        listModels: fixture1.listModels,
        defaultModel: fixture1.defaultModel,
      }),
      FabricDaemonServer.start({
        agentDir,
        runtimeDir: runtime2,
        stateDir,
        buildHash: "racebuild002",
        maxShards: 1,
        idleExitMs: 0,
        inProcessShards: true,
        models: fixture2.models,
        listModels: fixture2.listModels,
        defaultModel: fixture2.defaultModel,
      }),
    ]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<FabricDaemonServer> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    for (const f of fulfilled) cleanups.push(() => f.value.close());

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toMatch(/already owns stateDir/);

    const winner = fulfilled[0]!.value;
    const owner = JSON.parse(fs.readFileSync(path.join(stateDir, "owner.json"), "utf8")) as { buildHash: string };
    expect(owner.buildHash).toBe(winner.paths.buildHash);

    await winner.close();
    expect(fs.existsSync(path.join(stateDir, "owner.json"))).toBe(false);
  }, 30_000);
});
