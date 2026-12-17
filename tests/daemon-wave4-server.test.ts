import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { WorktreeManager } from "../src/agents/worktree-manager.js";
import { FabricDaemonClient, FabricDaemonServer } from "../src/daemon.js";
import { DAEMON_STATE_SCHEMA_VERSION } from "../src/daemon/protocol.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "wave4-test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Wave 4 Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "shared.txt"), "base\n", "utf8");
  execFileSync("git", ["add", "shared.txt"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

function createOfflineModels(
  handler: (context: { messages: Array<{ role?: string; content?: unknown }> }) => ReturnType<typeof fauxAssistantMessage>,
) {
  const models = createModels();
  const faux = fauxProvider({
    provider: "offline",
    models: [{ id: "fast", reasoning: true, input: ["text"] }],
    tokensPerSecond: 100_000,
  });
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 120 }, () => handler));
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

function lastMessageText(messages: Array<{ role?: string; content?: unknown }>): string {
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

async function waitFor<T>(
  fn: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5_000,
  label: string | (() => string) = "Wave 4 condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  const msg = typeof label === "function" ? label() : label;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${msg}`);
}

describe("FabricDaemonServer Wave 4 integration", () => {
  it("persists parkReason + parkedAt across restart, serves factoryListParkedWorktrees, keeps dry-run pure, and clears on clean merge", async () => {
    const root = makeTempDir("pf-w4-park-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const repoDir = path.join(root, "repo");
    const buildHash = "testwave4park";
    initGitRepo(repoDir);

    const wtManager = new WorktreeManager();
    const conflictLease = await wtManager.create("job:park-conflict", repoDir, "wt-conflict", true);
    fs.writeFileSync(path.join(conflictLease.path, "shared.txt"), "worktree-change\n", "utf8");
    execFileSync("git", ["add", "shared.txt"], { cwd: conflictLease.path, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "worktree conflict"], { cwd: conflictLease.path, stdio: "ignore" });

    const verifyLease = await wtManager.create("conv-verify-park", repoDir, "wt-verify", true);
    fs.writeFileSync(path.join(verifyLease.path, "feature.txt"), "feature-ok\n", "utf8");
    execFileSync("git", ["add", "feature.txt"], { cwd: verifyLease.path, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feature commit"], { cwd: verifyLease.path, stdio: "ignore" });

    const unparkedLease = await wtManager.create("conv-active-unparked", repoDir, "wt-unparked", true);

    // Advance main on shared.txt so conflictLease collides cleanly during merge.
    fs.writeFileSync(path.join(repoDir, "shared.txt"), "main-change\n", "utf8");
    execFileSync("git", ["add", "shared.txt"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "main conflict"], { cwd: repoDir, stdio: "ignore" });

    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    let server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    let client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    await client!.createConversation({
      id: "job:park-conflict",
      kind: "agent",
      name: "park-conflict-job",
      cwd: conflictLease.cwd,
      worktree: {
        gitRoot: conflictLease.gitRoot,
        path: conflictLease.path,
        cwd: conflictLease.cwd,
        branch: conflictLease.branch,
        ...(conflictLease.baseRef ? { baseRef: conflictLease.baseRef } : {}),
        backend: "git",
      },
    });
    await client!.createConversation({
      id: "conv-verify-park",
      kind: "agent",
      name: "verify-park-conv",
      cwd: verifyLease.cwd,
      worktree: {
        gitRoot: verifyLease.gitRoot,
        path: verifyLease.path,
        cwd: verifyLease.cwd,
        branch: verifyLease.branch,
        ...(verifyLease.baseRef ? { baseRef: verifyLease.baseRef } : {}),
        backend: "git",
      },
    });
    await client!.createConversation({
      id: "conv-active-unparked",
      kind: "session",
      name: "active-unparked",
      cwd: unparkedLease.cwd,
      worktree: {
        gitRoot: unparkedLease.gitRoot,
        path: unparkedLease.path,
        cwd: unparkedLease.cwd,
        branch: unparkedLease.branch,
        ...(unparkedLease.baseRef ? { baseRef: unparkedLease.baseRef } : {}),
        backend: "git",
      },
    });

    // Dry-run merge must NOT persist parkReason or parkedAt.
    const dryMerge = await server.mergeConversation("job:park-conflict", {
      strategy: "merge",
      cleanup: false,
      dryRun: true,
    });
    expect(dryMerge.dryRun).toBe(true);
    expect(dryMerge.parked).toBe(true);
    expect(dryMerge.parkReason).toBe("conflicts");
    expect((await client!.factoryListParkedWorktrees()).worktrees).toEqual([]);

    // Real conflicting merge parks and persists parkReason="conflicts" + parkedAt.
    const conflictMerge = await server.mergeConversation("job:park-conflict", {
      strategy: "merge",
      cleanup: false,
    });
    expect(conflictMerge.parked).toBe(true);
    expect(conflictMerge.parkReason).toBe("conflicts");

    // Ensure distinct parkedAt ordering between the two parked worktrees.
    await new Promise((r) => setTimeout(r, 15));

    // Real post-merge verify failure rolls back merge and persists parkReason="post_merge_verify_failed".
    const verifyFailMerge = await server.mergeConversation("conv-verify-park", {
      strategy: "merge",
      cleanup: false,
      verify: { command: "exit 1", sandbox: "off" },
    });
    expect(verifyFailMerge.merged).toBe(false);
    expect(verifyFailMerge.parked).toBe(true);
    expect(verifyFailMerge.parkReason).toBe("post_merge_verify_failed");

    const parkedDefault = await client!.factoryListParkedWorktrees();
    expect(parkedDefault.worktrees.map((w) => w.conversationId)).toEqual([
      "conv-verify-park",
      "job:park-conflict",
    ]);
    expect(parkedDefault.worktrees[0]).toMatchObject({
      conversationId: "conv-verify-park",
      existsOnDisk: true,
      worktree: {
        parkReason: "post_merge_verify_failed",
      },
    });
    expect(parkedDefault.worktrees[0]?.jobId).toBeUndefined();
    expect("jobId" in parkedDefault.worktrees[0]!).toBe(false);
    expect(typeof parkedDefault.worktrees[0]?.worktree.parkedAt).toBe("number");

    expect(parkedDefault.worktrees[1]).toMatchObject({
      conversationId: "job:park-conflict",
      jobId: "park-conflict",
      existsOnDisk: true,
      worktree: {
        parkReason: "conflicts",
      },
    });
    expect(typeof parkedDefault.worktrees[1]?.worktree.parkedAt).toBe("number");
    expect((await client!.status()).factory?.parkedWorktrees).toBe(2);

    const withUnparked = await client!.factoryListParkedWorktrees({ includeUnparked: true });
    expect(withUnparked.worktrees.map((w) => w.conversationId)).toEqual([
      "conv-verify-park",
      "job:park-conflict",
      "conv-active-unparked",
    ]);

    // Dry-run clean merge on an already-parked worktree must NOT clear parkReason.
    const dryClean = await server.mergeConversation("conv-verify-park", {
      strategy: "merge",
      cleanup: false,
      dryRun: true,
      verify: { command: "true", sandbox: "off" },
    });
    expect(dryClean.dryRun).toBe(true);
    expect(dryClean.merged).toBe(true);

    // Restart FabricDaemonServer and confirm parkReason + parkedAt survive restart.
    await client!.close();
    await server.close();
    server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash });
    expect(client).toBeDefined();

    const afterRestart = await client!.factoryListParkedWorktrees();
    expect(afterRestart.worktrees.map((w) => w.conversationId)).toEqual([
      "conv-verify-park",
      "job:park-conflict",
    ]);
    expect(afterRestart.worktrees[0]?.worktree.parkReason).toBe("post_merge_verify_failed");
    expect(afterRestart.worktrees[1]?.worktree.parkReason).toBe("conflicts");

    // Subsequent clean merge with cleanup: false clears parkReason & parkedAt.
    const cleanMerge = await server.mergeConversation("conv-verify-park", {
      strategy: "merge",
      cleanup: false,
      verify: { command: "true", sandbox: "off" },
    });
    expect(cleanMerge.merged).toBe(true);
    expect(cleanMerge.cleanedUp).toBeUndefined();
    expect(fs.existsSync(path.join(repoDir, "feature.txt"))).toBe(true);

    const parkedAfterClean = await client!.factoryListParkedWorktrees();
    expect(parkedAfterClean.worktrees.map((w) => w.conversationId)).toEqual(["job:park-conflict"]);
    expect((await client!.status()).factory?.parkedWorktrees).toBe(1);

    const allAfterClean = await client!.factoryListParkedWorktrees({ includeUnparked: true });
    const clearedEntry = allAfterClean.worktrees.find((w) => w.conversationId === "conv-verify-park");
    expect(clearedEntry).toBeDefined();
    expect(clearedEntry?.worktree.parkReason).toBeUndefined();
    expect(clearedEntry?.worktree.parkedAt).toBeUndefined();
  });

  it("applies upstream DAG handoff on prompt + actor_turn jobs (respecting injectUpstream: false) and supports cascade retry RPC", async () => {
    const root = makeTempDir("pf-w4-dag-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const repoDir = path.join(root, "repo");
    const buildHash = "testwave4dag";
    initGitRepo(repoDir);

    let shouldFailRoot = true;
    const seenPrompts: string[] = [];
    const offline = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      seenPrompts.push(prompt);
      if (prompt.includes("CASCADE_ROOT") && shouldFailRoot) {
        throw new Error("simulated root failure");
      }
      if (prompt.includes("PRODUCE_ROOT")) {
        return fauxAssistantMessage("root-artifact-v1");
      }
      return fauxAssistantMessage(`ok:${prompt.slice(0, 60)}`);
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    // 1. Upstream DAG handoff across prompt jobs (injected vs injectUpstream: false) and actor_turn.
    const actor = await client!.factoryUpsertActor({
      name: "dag-actor",
      cwd: repoDir,
      enabled: true,
      definition: {
        instructions: "Consume upstream DAG outputs",
        model: "offline/fast",
      },
    });

    const rootJob = await client!.factoryEnqueueJob({
      prompt: "PRODUCE_ROOT",
      name: "root-producer",
      cwd: repoDir,
      worktree: true,
      autoMerge: false,
    });
    const childInjected = await client!.factoryEnqueueJob({
      prompt: "CHILD_INJECTED",
      cwd: repoDir,
      worktree: false,
      dependsOn: [rootJob.id],
    });
    const childOptOut = await client!.factoryEnqueueJob({
      prompt: "CHILD_OPT_OUT",
      cwd: repoDir,
      worktree: false,
      dependsOn: [rootJob.id],
      injectUpstream: false,
    });
    const actorChild = await client!.factoryEnqueueJob({
      kind: "actor_turn",
      actorId: actor.id,
      message: "ACTOR_CHILD",
      cwd: repoDir,
      dependsOn: [rootJob.id],
    });

    await waitFor(async () => {
      const [j1, j2, j3, j4] = await Promise.all([
        client!.factoryGetJob(rootJob.id),
        client!.factoryGetJob(childInjected.id),
        client!.factoryGetJob(childOptOut.id),
        client!.factoryGetJob(actorChild.id),
      ]);
      return j1?.status === "Completed" &&
        j2?.status === "Completed" &&
        j3?.status === "Completed" &&
        j4?.status === "Completed"
        ? true
        : undefined;
    });

    const injectedPrompt = seenPrompts.find((p) => p.includes("CHILD_INJECTED"));
    expect(injectedPrompt).toBeDefined();
    expect(injectedPrompt).toContain("<upstream_dependencies>");
    expect(injectedPrompt).toContain(rootJob.id);
    expect(injectedPrompt).toContain("root-artifact-v1");
    expect(injectedPrompt).toContain("branch:");

    const optOutPrompt = seenPrompts.find((p) => p.includes("CHILD_OPT_OUT"));
    expect(optOutPrompt).toBe("CHILD_OPT_OUT");

    const actorPrompt = seenPrompts.find((p) => p.includes("ACTOR_CHILD"));
    expect(actorPrompt).toBeDefined();
    expect(actorPrompt).toContain("<upstream_dependencies>");
    expect(actorPrompt).toContain(rootJob.id);
    expect(actorPrompt).toContain("root-artifact-v1");

    // 2. End-to-end factoryRetryJob(id, { cascade: true }) over daemon RPC.
    const failRoot = await client!.factoryEnqueueJob({
      prompt: "CASCADE_ROOT",
      cwd: repoDir,
      worktree: false,
      maxAttempts: 1,
    });
    const childFail = await client!.factoryEnqueueJob({
      prompt: "CASCADE_FAIL_CHILD",
      cwd: repoDir,
      worktree: false,
      dependsOn: [failRoot.id],
      onDependencyFailure: "fail",
    });
    const childBlock = await client!.factoryEnqueueJob({
      prompt: "CASCADE_BLOCK_CHILD",
      cwd: repoDir,
      worktree: false,
      dependsOn: [failRoot.id],
      onDependencyFailure: "block",
    });
    const childSkip = await client!.factoryEnqueueJob({
      prompt: "CASCADE_SKIP_CHILD",
      cwd: repoDir,
      worktree: false,
      dependsOn: [failRoot.id],
      onDependencyFailure: "skip",
    });

    await waitFor(async () => {
      const [r, cf, cb, cs] = await Promise.all([
        client!.factoryGetJob(failRoot.id),
        client!.factoryGetJob(childFail.id),
        client!.factoryGetJob(childBlock.id),
        client!.factoryGetJob(childSkip.id),
      ]);
      return r?.status === "DeadLetter" &&
        cf?.status === "DeadLetter" &&
        cb?.status === "Cancelled" &&
        cs?.status === "Completed"
        ? true
        : undefined;
    });

    shouldFailRoot = false;
    const retried = await client!.factoryRetryJob(failRoot.id, { cascade: true });
    expect(retried.id).toBe(failRoot.id);
    expect(retried.retriedDescendants).toEqual(expect.arrayContaining([childFail.id, childBlock.id]));
    expect(retried.retriedDescendants).not.toContain(childSkip.id);

    let lastSnapshot: unknown;
    await waitFor(async () => {
      const [r, cf, cb] = await Promise.all([
        client!.factoryGetJob(failRoot.id),
        client!.factoryGetJob(childFail.id),
        client!.factoryGetJob(childBlock.id),
      ]);
      lastSnapshot = {
        r: { status: r?.status, attempts: r?.attempts, err: r?.error },
        cf: { status: cf?.status, attempts: cf?.attempts, err: cf?.error },
        cb: { status: cb?.status, attempts: cb?.attempts, err: cb?.error },
      };
      return r?.status === "Completed" && cf?.status === "Completed" && cb?.status === "Completed"
        ? true
        : undefined;
    }, 3_000, () => `cascade retry (${JSON.stringify(lastSnapshot)})`);
  });

  it("wires factoryMaxRssMb RSS backpressure into FabricDaemonServer and pauses job claims above limit", async () => {
    const root = makeTempDir("pf-w4-rss-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
    const workDir = path.join(root, "work");
    const buildHash = "testwave4rss";
    fs.mkdirSync(workDir, { recursive: true });

    let executed = 0;
    const offline = createOfflineModels(() => {
      executed += 1;
      return fauxAssistantMessage("should-not-run");
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      factoryMaxRssMb: 1,
      factoryAutoGcIntervalMs: 0,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const job = await client!.factoryEnqueueJob({
      prompt: "rss-held-job",
      cwd: workDir,
      worktree: false,
    });

    const status = await waitFor(async () => {
      const snap = await client!.status();
      return snap.factory?.rssBytes !== undefined ? snap.factory : undefined;
    });

    expect(status.rssLimitBytes).toBe(1024 * 1024);
    expect(status.rssBackpressure).toBe(true);
    expect(status.rssBytes).toBeGreaterThanOrEqual(1024 * 1024);
    expect(executed).toBe(0);
    expect((await client!.factoryGetJob(job.id))?.status).toBe("Queued");
  });
});
