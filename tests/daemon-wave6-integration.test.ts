import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { FabricDaemonClient, FabricDaemonServer } from "../src/daemon.js";
import { DAEMON_STATE_SCHEMA_VERSION, type DaemonFactoryEvent } from "../src/daemon/protocol.js";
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
});
