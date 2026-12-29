import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { WorktreeManager } from "../src/agents/worktree-manager.js";
import { FabricDaemonClient, FabricDaemonServer } from "../src/daemon.js";
import { DAEMON_STATE_SCHEMA_VERSION } from "../src/daemon/protocol.js";
import { createDaemonExecutionEnv, SandboxedNodeExecutionEnv } from "../src/daemon/sandbox-env.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const initGitRepo = (repoDir: string): void => {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "wave5-test@example.com");
  git(repoDir, "config", "user.name", "Wave 5 Test");
  fs.writeFileSync(path.join(repoDir, "shared.txt"), "base\n", "utf8");
  git(repoDir, "add", "shared.txt");
  git(repoDir, "commit", "-m", "init");
};

const commitFile = (cwd: string, name: string, content: string): string => {
  fs.writeFileSync(path.join(cwd, name), content, "utf8");
  git(cwd, "add", name);
  git(cwd, "commit", "-m", `add ${name}`);
  return git(cwd, "rev-parse", "HEAD");
};

type Ctx = { messages: Array<{ role?: string; content?: unknown }>; systemPrompt?: string };
type Handler = (ctx: Ctx) => ReturnType<typeof fauxAssistantMessage>;

const lastMessageText = (messages: Ctx["messages"]): string => {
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
};

/** Two offline providers so a retry that rotates models is observable from which handler ran. */
const createModelsFixture = (handlers: { fast: Handler; alt?: Handler }) => {
  const models = createModels();
  const make = (provider: string, id: string, handler: Handler) => {
    const faux = fauxProvider({ provider, models: [{ id, reasoning: true, input: ["text"] }], tokensPerSecond: 100_000 });
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 120 }, () => handler as never));
  };
  make("offline", "fast", handlers.fast);
  make("backup", "alt", handlers.alt ?? handlers.fast);
  const summary = (provider: string, id: string) => ({
    provider,
    id,
    name: `${provider} ${id}`,
    key: `${provider}/${id}`,
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 8_192,
    input: ["text"],
  });
  return {
    models,
    listModels: () => [summary("offline", "fast"), summary("backup", "alt")],
    defaultModel: () => ({ provider: "offline", modelId: "fast" }),
  };
};

const waitFor = async <T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 20_000, label = "Wave 5 condition"): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
};

interface Harness {
  root: string;
  agentDir: string;
  repoDir: string;
  server: FabricDaemonServer;
  client: FabricDaemonClient;
}

const startHarness = async (
  fixture: ReturnType<typeof createModelsFixture>,
  options: { config?: Record<string, unknown>; setup?: (repoDir: string, agentDir: string) => void } = {},
): Promise<Harness> => {
  const root = makeTempDir("pf-w5-");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "run");
  const stateDir = path.join(root, "fabric-daemon", DAEMON_STATE_SCHEMA_VERSION);
  const repoDir = path.join(root, "repo");
  const buildHash = `testwave5${path.basename(root).slice(-6)}`;
  initGitRepo(repoDir);
  options.setup?.(repoDir, agentDir);
  if (options.config) {
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "fabric.json"), JSON.stringify(options.config), "utf8");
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
  });
  cleanups.push(() => server.close());
  const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash });
  expect(client).toBeDefined();
  cleanups.push(() => client!.close());
  return { root, agentDir, repoDir, server, client: client! };
};

const worktreeOf = (job: { result?: unknown } | undefined): { path: string; branch: string; baseRef?: string; gitRoot: string } => {
  const wt = (job?.result as { worktree?: { path: string; branch: string; baseRef?: string; gitRoot: string } } | undefined)?.worktree;
  if (!wt) throw new Error("job result has no worktree");
  return wt;
};

const settled = async (h: Harness, id: string, status = "Completed") =>
  waitFor(async () => {
    const job = await h.client.factoryGetJob(id);
    if (job?.status === "DeadLetter" && status !== "DeadLetter") throw new Error(`job ${id} dead-lettered: ${job.error}`);
    return job?.status === status ? job : undefined;
  }, 25_000, `job ${id} ${status}`);

const bwrapAvailable = (() => {
  try {
    const env = createDaemonExecutionEnv({ cwd: os.tmpdir(), mode: "bwrap" });
    return env instanceof SandboxedNodeExecutionEnv && env.sandbox.applied === "bwrap";
  } catch {
    return false;
  }
})();

describe("Wave 5 daemon integration", () => {
  it("chains a downstream worktree job from an unmerged upstream branch and honors chainWorktree:false", async () => {
    const h = await startHarness(createModelsFixture({ fast: () => fauxAssistantMessage("ok") }));
    const upstream = await h.client.factoryEnqueueJob({ prompt: "UPSTREAM", cwd: h.repoDir, worktree: true, autoMerge: false });
    const upstreamJob = await settled(h, upstream.id);
    const upstreamWt = worktreeOf(upstreamJob);
    const upstreamSha = commitFile(upstreamWt.path, "upstream.txt", "from-upstream\n");

    const chained = await h.client.factoryEnqueueJob({
      prompt: "CHAINED",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      dependsOn: [upstream.id],
    });
    const optedOut = await h.client.factoryEnqueueJob({
      prompt: "OPT_OUT",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      dependsOn: [upstream.id],
      chainWorktree: false,
    });
    const chainedWt = worktreeOf(await settled(h, chained.id));
    const optOutWt = worktreeOf(await settled(h, optedOut.id));

    expect(fs.readFileSync(path.join(chainedWt.path, "upstream.txt"), "utf8")).toBe("from-upstream\n");
    expect(chainedWt.baseRef).toBe(upstreamSha);
    expect(git(chainedWt.path, "merge-base", "--is-ancestor", upstreamSha, "HEAD")).toBe("");
    expect(fs.existsSync(path.join(optOutWt.path, "upstream.txt"))).toBe(false);
    // The upstream branch was never merged into main.
    expect(fs.existsSync(path.join(h.repoDir, "upstream.txt"))).toBe(false);
  }, 60_000);

  it("resets the worktree on retry and rotates fallback models", async () => {
    const seen: Array<{ provider: string; prompt: string }> = [];
    const fixture = createModelsFixture({
      fast: (ctx) => {
        seen.push({ provider: "offline", prompt: lastMessageText(ctx.messages) });
        throw new Error("primary model exploded");
      },
      alt: (ctx) => {
        seen.push({ provider: "backup", prompt: lastMessageText(ctx.messages) });
        return fauxAssistantMessage("recovered-on-backup");
      },
    });
    const h = await startHarness(fixture, {
      config: { models: { aliases: { smart: ["offline/fast", "backup/alt"] } } },
    });
    const job = await h.client.factoryEnqueueJob({
      prompt: "RETRY_ME",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      maxAttempts: 3,
      model: "smart",
    });

    // First attempt fails on the primary; leave stale work behind in its worktree before the retry starts.
    const retryWait = await waitFor(async () => {
      const current = await h.client.factoryGetJob(job.id);
      return current?.status === "RetryWait" ? current : undefined;
    }, 25_000, "RetryWait");
    expect(retryWait.attempts).toBe(1);
    const staleWorktree = (await h.client.getConversation(`job:${job.id}`)).worktree;
    expect(staleWorktree).toBeDefined();
    commitFile(staleWorktree!.path, "stale.txt", "stale-attempt\n");
    const staleSha = git(staleWorktree!.path, "rev-parse", "HEAD");

    const done = await settled(h, job.id);
    const freshWt = worktreeOf(done);
    expect((done.result as { text?: string }).text).toContain("recovered-on-backup");
    expect(seen.some((s) => s.provider === "offline")).toBe(true);
    expect(seen.at(-1)?.provider).toBe("backup");
    // Clean reset: the stale commit is gone from the fresh worktree and its branch.
    expect(fs.existsSync(path.join(freshWt.path, "stale.txt"))).toBe(false);
    expect(git(freshWt.path, "rev-parse", "HEAD")).not.toBe(staleSha);
    expect(git(h.repoDir, "branch", "--list", "--contains", staleSha)).toBe("");
  }, 60_000);

  it("rotates to explicit fallbackModels on retry when the job has no primary model", async () => {
    const seen: string[] = [];
    const fixture = createModelsFixture({
      fast: () => {
        seen.push("offline");
        throw new Error("default model exploded");
      },
      alt: () => {
        seen.push("backup");
        return fauxAssistantMessage("recovered-on-fallback");
      },
    });
    const h = await startHarness(fixture);
    const job = await h.client.factoryEnqueueJob({
      prompt: "NO_PRIMARY",
      cwd: h.repoDir,
      worktree: false,
      maxAttempts: 3,
      fallbackModels: ["backup/alt"],
    });
    const done = await settled(h, job.id);
    expect((done.result as { text?: string }).text).toContain("recovered-on-fallback");
    expect(seen[0]).toBe("offline");
    expect(seen.at(-1)).toBe("backup");
  }, 60_000);

  it("runs a job without a model on the configured factory defaultModel alias chain", async () => {
    const seen: string[] = [];
    const fixture = createModelsFixture({
      fast: () => {
        seen.push("offline");
        return fauxAssistantMessage("ran-on-second-target");
      },
      alt: () => {
        seen.push("backup");
        throw new Error("first configured target exploded");
      },
    });
    const h = await startHarness(fixture, {
      config: {
        models: { aliases: { flash: ["backup/alt", "offline/fast"] } },
        agents: { factory: { defaultModel: "flash" } },
      },
    });
    const job = await h.client.factoryEnqueueJob({
      prompt: "NO_MODEL",
      cwd: h.repoDir,
      worktree: false,
      maxAttempts: 2,
    });
    const done = await settled(h, job.id);
    expect((done.result as { text?: string }).text).toContain("ran-on-second-target");
    expect(seen[0]).toBe("backup");
    expect(seen.at(-1)).toBe("offline");
  }, 60_000);

  it("fails a modelMatch exact job without a provider/modelId model instead of using the default model", async () => {
    const seen: string[] = [];
    const h = await startHarness(
      createModelsFixture({
        fast: () => {
          seen.push("offline");
          return fauxAssistantMessage("should-not-run");
        },
      }),
    );
    const noModel = await h.client.factoryEnqueueJob({
      prompt: "EXACT_NO_MODEL",
      cwd: h.repoDir,
      worktree: false,
      maxAttempts: 1,
      modelMatch: "exact",
    });
    const missing = await h.client.factoryEnqueueJob({
      prompt: "EXACT_MISSING",
      cwd: h.repoDir,
      worktree: false,
      maxAttempts: 1,
      modelMatch: "exact",
      model: "offline/not-listed",
    });
    const noModelDead = await settled(h, noModel.id, "DeadLetter");
    const missingDead = await settled(h, missing.id, "DeadLetter");
    expect(noModelDead.error).toContain("modelMatch 'exact' requires an explicit provider/modelId model");
    expect(missingDead.error).toBeDefined();
    expect(seen).toEqual([]);

    // The shard resolves exact strictly too: no swallowed errors, no default-model fallback.
    await expect(
      h.server.createConversation({ id: "exact-missing", cwd: h.repoDir, model: "offline/not-listed", modelMatch: "exact" }),
    ).rejects.toThrow();
    await expect(
      h.server.createConversation({ id: "exact-bare", cwd: h.repoDir, modelMatch: "exact" }),
    ).rejects.toThrow(/explicit provider\/modelId/);
    const listed = await h.server.createConversation({
      id: "exact-listed",
      cwd: h.repoDir,
      model: "backup/alt",
      modelMatch: "exact",
    });
    expect(listed.model).toBe("backup/alt");
  }, 60_000);

  it("still applies config defaults when a runner module fails to preload", async () => {
    const seen: string[] = [];
    const fixture = createModelsFixture({
      fast: () => {
        seen.push("offline");
        return fauxAssistantMessage("FAST");
      },
      alt: () => {
        seen.push("backup");
        return fauxAssistantMessage("ALT");
      },
    });
    const h = await startHarness(fixture, {
      config: {
        agents: { runnerModules: ["/nonexistent/pi-fabric-missing-runner.mjs"] },
        models: { aliases: { smart: ["backup/alt"] } },
      },
    });
    const job = await h.client.factoryEnqueueJob({ prompt: "ALIAS_ME", cwd: h.repoDir, worktree: false, model: "smart" });
    const done = await settled(h, job.id);
    expect((done.result as { text?: string }).text).toContain("ALT");
    expect(seen).toEqual(["backup"]);
  }, 60_000);

  it("records a terminal verify failure observation and injects it into later conversations", async () => {
    const prompts: Array<{ prompt: string; systemPrompt: string }> = [];
    const h = await startHarness(
      createModelsFixture({
        fast: (ctx) => {
          prompts.push({ prompt: lastMessageText(ctx.messages), systemPrompt: ctx.systemPrompt ?? JSON.stringify(ctx) });
          return fauxAssistantMessage("attempted");
        },
      }),
    );
    const failing = await h.client.factoryEnqueueJob({
      prompt: "VERIFY_FAIL_JOB",
      cwd: h.repoDir,
      worktree: false,
      maxAttempts: 1,
      verify: {
        command: `node -e "console.error('src/widget.ts:12:5 - error TS2322: wave5 boom');process.exit(1)"`,
        maxFixRounds: 0,
      },
    });
    await settled(h, failing.id, "DeadLetter");

    const store = path.join(h.repoDir, ".pi", "fabric", "observations.jsonl");
    const records = await waitFor(() => {
      if (!fs.existsSync(store)) return undefined;
      const lines = fs.readFileSync(store, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      return lines.some((r) => (r.tags ?? []).includes("verify-failed")) ? lines : undefined;
    }, 10_000, "verify-failed observation");
    const failed = records.find((r) => (r.tags ?? []).includes("verify-failed"));
    expect(failed.content).toContain("src/widget.ts:12");

    const later = await h.client.factoryEnqueueJob({ prompt: "LATER_JOB", cwd: h.repoDir, worktree: false });
    await settled(h, later.id);
    const laterCall = prompts.find((p) => p.prompt.includes("LATER_JOB"));
    expect(laterCall).toBeDefined();
    expect(laterCall!.systemPrompt).toContain("src/widget.ts:12");
  }, 60_000);

  it("preloads named skills into the system prompt and passes the explicit catalog", async () => {
    const prompts: Array<{ prompt: string; systemPrompt: string }> = [];
    const h = await startHarness(
      createModelsFixture({
        fast: (ctx) => {
          prompts.push({ prompt: lastMessageText(ctx.messages), systemPrompt: ctx.systemPrompt ?? JSON.stringify(ctx) });
          return fauxAssistantMessage("skilled");
        },
      }),
      {
        setup: (repoDir) => {
          const dir = path.join(repoDir, ".pi", "skills", "wave5-skill");
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, "SKILL.md"),
            "---\nname: wave5-skill\ndescription: wave5 skill\n---\n\nWAVE5_SKILL_BODY_MARKER\n",
          );
        },
      },
    );
    const job = await h.client.factoryEnqueueJob({
      prompt: "USE_SKILL",
      cwd: h.repoDir,
      worktree: false,
      skills: ["wave5-skill"],
    });
    await settled(h, job.id);
    const call = prompts.find((p) => p.prompt.includes("USE_SKILL"));
    expect(call?.systemPrompt).toContain("WAVE5_SKILL_BODY_MARKER");

    const bad = await h.client.factoryEnqueueJob({
      prompt: "MISSING_SKILL",
      cwd: h.repoDir,
      worktree: false,
      maxAttempts: 1,
      skills: ["does-not-exist"],
    });
    const dead = await settled(h, bad.id, "DeadLetter");
    expect(dead.error).toMatch(/does-not-exist/);
  }, 60_000);

  it("roots memory observe/observations at the repo root for a worktree conversation", async () => {
    const fixture = createModelsFixture({
      fast: (ctx) => {
        const prompt = lastMessageText(ctx.messages);
        if (prompt.includes("MEMORY_JOB")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("fabric_exec", {
                code: `
                  await memory.observe({ kind: "fact", scope: "project", content: "wave5-memory-root-fact", tags: ["wave5"] });
                  const listed = await memory.observations({ scope: "project" });
                  return { total: listed.total, contents: listed.observations.map((o) => o.content) };
                `,
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage(`done:${JSON.stringify(ctx.messages.at(-1)).slice(0, 2000)}`);
      },
    });
    const h = await startHarness(fixture);
    const job = await h.client.factoryEnqueueJob({ prompt: "MEMORY_JOB", cwd: h.repoDir, worktree: true, autoMerge: false });
    const done = await settled(h, job.id);
    const wt = worktreeOf(done);
    expect((done.result as { text?: string }).text).toContain("wave5-memory-root-fact");

    const rootStore = path.join(h.repoDir, ".pi", "fabric", "observations.jsonl");
    expect(fs.readFileSync(rootStore, "utf8")).toContain("wave5-memory-root-fact");
    expect(fs.existsSync(path.join(wt.path, ".pi", "fabric", "observations.jsonl"))).toBe(false);
  }, 60_000);

  it("auto-rebases a diverged worktree, refreshes its stored baseRef, and honors the RPC option", async () => {
    const h = await startHarness(createModelsFixture({ fast: () => fauxAssistantMessage("ok") }));
    const wtManager = new WorktreeManager();
    const makeLease = async (id: string, name: string) => {
      const lease = await wtManager.create(id, h.repoDir, name, true);
      await h.client.createConversation({
        id,
        kind: "agent",
        name,
        cwd: lease.cwd,
        worktree: {
          gitRoot: lease.gitRoot,
          path: lease.path,
          cwd: lease.cwd,
          branch: lease.branch,
          ...(lease.baseRef ? { baseRef: lease.baseRef } : {}),
          backend: "git",
        },
      });
      return lease;
    };
    const first = await makeLease("conv-rb-first", "rb-first");
    const second = await makeLease("conv-rb-second", "rb-second");
    const third = await makeLease("conv-rb-third", "rb-third");
    commitFile(first.path, "first.txt", "first\n");
    commitFile(second.path, "second.txt", "second\n");
    commitFile(third.path, "third.txt", "third\n");

    const firstMerge = await h.server.mergeConversation("conv-rb-first", { strategy: "ff-only", cleanup: false });
    expect(firstMerge.merged).toBe(true);

    const noRebase = await h.server.mergeConversation("conv-rb-second", {
      strategy: "ff-only",
      cleanup: false,
      autoRebase: false,
    });
    expect(noRebase.merged).toBe(false);
    expect(noRebase.parkReason).toBe("diverged");

    const rebased = await h.server.mergeConversation("conv-rb-second", { strategy: "ff-only", cleanup: false, autoRebase: true });
    expect(rebased.merged).toBe(true);
    expect(rebased.rebased).toBe(true);
    expect(rebased.rebasedOnto).toBeDefined();
    const stored = (await h.client.getConversation("conv-rb-second")).worktree;
    expect(stored?.baseRef).toBe(rebased.rebasedOnto);
    expect(stored?.parkReason).toBeUndefined();
    expect(fs.existsSync(path.join(h.repoDir, "second.txt"))).toBe(true);

    // Over RPC: the autoRebase flag is forwarded (a bad non-boolean is ignored, not forwarded).
    const viaRpc = await h.client.call<{ merged: boolean; rebased?: boolean }>("conversation.merge", {
      conversationId: "conv-rb-third",
      strategy: "ff-only",
      cleanup: false,
      autoRebase: true,
    });
    expect(viaRpc.merged).toBe(true);
    expect(viaRpc.rebased).toBe(true);
    expect(git(h.repoDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  }, 60_000);

  it("forwards autoRebase through the shard agents.merge and factory.mergeJob bridges", async () => {
    let execCode = "";
    const fixture = createModelsFixture({
      fast: (ctx) => {
        const prompt = lastMessageText(ctx.messages);
        if (prompt.includes("EXEC_MERGE")) {
          return fauxAssistantMessage([fauxToolCall("fabric_exec", { code: execCode })], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("ok");
      },
    });
    const h = await startHarness(fixture);
    const wtManager = new WorktreeManager();
    const makeLease = async (id: string, name: string) => {
      const lease = await wtManager.create(id, h.repoDir, name, true);
      await h.client.createConversation({
        id,
        kind: "agent",
        name,
        cwd: lease.cwd,
        worktree: {
          gitRoot: lease.gitRoot,
          path: lease.path,
          cwd: lease.cwd,
          branch: lease.branch,
          ...(lease.baseRef ? { baseRef: lease.baseRef } : {}),
          backend: "git",
        },
      });
      return lease;
    };
    const runExec = async (code: string) => {
      execCode = code;
      const job = await h.client.factoryEnqueueJob({ prompt: "EXEC_MERGE", cwd: h.repoDir, worktree: false });
      await settled(h, job.id);
    };

    // agents.merge: the second branch diverges once the first lands; only autoRebase can fast-forward it.
    const a = await makeLease("conv-fx-a", "fx-a");
    const b = await makeLease("conv-fx-b", "fx-b");
    commitFile(a.path, "fx-a.txt", "a\n");
    commitFile(b.path, "fx-b.txt", "b\n");
    expect((await h.server.mergeConversation("conv-fx-a", { strategy: "ff-only", cleanup: false })).merged).toBe(true);
    await runExec(`return await agents.merge({ id: "conv-fx-b", strategy: "ff-only", cleanup: false, autoRebase: true });`);
    expect(fs.existsSync(path.join(h.repoDir, "fx-b.txt"))).toBe(true);

    // factory.mergeJob: same shape through the factory bridge.
    const j1 = await h.client.factoryEnqueueJob({ prompt: "J1", cwd: h.repoDir, worktree: true, autoMerge: false });
    const j2 = await h.client.factoryEnqueueJob({ prompt: "J2", cwd: h.repoDir, worktree: true, autoMerge: false });
    const wt1 = worktreeOf(await settled(h, j1.id));
    const wt2 = worktreeOf(await settled(h, j2.id));
    commitFile(wt1.path, "fx-j1.txt", "j1\n");
    commitFile(wt2.path, "fx-j2.txt", "j2\n");
    expect((await h.client.factoryMergeJob(j1.id, { strategy: "ff-only", cleanup: false })).merged).toBe(true);
    await runExec(`return await factory.mergeJob({ id: ${JSON.stringify(j2.id)}, strategy: "ff-only", cleanup: false, autoRebase: true });`);
    expect(fs.existsSync(path.join(h.repoDir, "fx-j2.txt"))).toBe(true);
  }, 90_000);

  it("chains from an explicit baseJobId that is not a dependency and fails loudly when it is unknown", async () => {
    const h = await startHarness(createModelsFixture({ fast: () => fauxAssistantMessage("ok") }));
    const upstream = await h.client.factoryEnqueueJob({ prompt: "BASE", cwd: h.repoDir, worktree: true, autoMerge: false });
    const upstreamWt = worktreeOf(await settled(h, upstream.id));
    const upstreamSha = commitFile(upstreamWt.path, "base.txt", "from-base\n");

    const chained = await h.client.factoryEnqueueJob({
      prompt: "CHAIN_BY_BASE_JOB",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      baseJobId: upstream.id,
    });
    const chainedWt = worktreeOf(await settled(h, chained.id));
    expect(chainedWt.baseRef).toBe(upstreamSha);
    expect(fs.readFileSync(path.join(chainedWt.path, "base.txt"), "utf8")).toBe("from-base\n");

    const unknown = await h.client.factoryEnqueueJob({
      prompt: "UNKNOWN_BASE",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      maxAttempts: 1,
      baseJobId: "job-does-not-exist",
    });
    const dead = await settled(h, unknown.id, "DeadLetter");
    expect(dead.error).toContain("Unknown baseJobId: job-does-not-exist");

    // Explicit baseJobId whose branch is gone fails loudly instead of silently starting from HEAD.
    git(h.repoDir, "worktree", "remove", "--force", upstreamWt.path);
    git(h.repoDir, "branch", "-D", "-f", upstreamWt.branch);
    const gone = await h.client.factoryEnqueueJob({
      prompt: "GONE_BASE",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      maxAttempts: 1,
      baseJobId: upstream.id,
    });
    const goneDead = await settled(h, gone.id, "DeadLetter");
    expect(goneDead.error).toContain(upstream.id);
  }, 90_000);

  it("fails loudly when an explicit baseJobId has no worktree branch to chain from", async () => {
    const h = await startHarness(createModelsFixture({ fast: () => fauxAssistantMessage("ok") }));
    const plain = await h.client.factoryEnqueueJob({ prompt: "NO_WT", cwd: h.repoDir, worktree: false, autoMerge: false });
    await settled(h, plain.id);
    const child = await h.client.factoryEnqueueJob({
      prompt: "CHILD_OF_NO_WT",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      maxAttempts: 1,
      baseJobId: plain.id,
    });
    const dead = await settled(h, child.id, "DeadLetter");
    expect(dead.error).toContain(`baseJobId ${plain.id} has no worktree branch`);

    // chainWorktree:false and an explicit baseRef still opt out without an error.
    const optOut = await h.client.factoryEnqueueJob({
      prompt: "OPT_OUT",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      baseJobId: plain.id,
      chainWorktree: false,
    });
    expect(worktreeOf(await settled(h, optOut.id)).baseRef).toBe(git(h.repoDir, "rev-parse", "HEAD"));
  }, 90_000);

  it("falls back to HEAD when a chained upstream branch was merged and deleted", async () => {
    const h = await startHarness(createModelsFixture({ fast: () => fauxAssistantMessage("ok") }));
    const upstream = await h.client.factoryEnqueueJob({ prompt: "UP", cwd: h.repoDir, worktree: true, autoMerge: false });
    const upstreamWt = worktreeOf(await settled(h, upstream.id));
    commitFile(upstreamWt.path, "gone.txt", "x\n");
    git(h.repoDir, "worktree", "remove", "--force", upstreamWt.path);
    git(h.repoDir, "branch", "-D", "-f", upstreamWt.branch);
    const child = await h.client.factoryEnqueueJob({
      prompt: "CHILD",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      dependsOn: [upstream.id],
    });
    const childWt = worktreeOf(await settled(h, child.id));
    expect(childWt.baseRef).toBe(git(h.repoDir, "rev-parse", "HEAD"));
    expect(fs.existsSync(path.join(childWt.path, "gone.txt"))).toBe(false);
  }, 60_000);

  it("chains downstream baseJobId and single dependsOn from an autoMerge-cleaned upstream targetHead", async () => {
    const h = await startHarness(
      createModelsFixture({
        fast: (ctx) => {
          const prompt = lastMessageText(ctx.messages);
          if (prompt.includes("AUTO_MERGE_UPSTREAM")) {
            return fauxAssistantMessage(
              [
                fauxToolCall("fabric_exec", {
                  code: 'await pi.write({ path: "up-merged.txt", content: "from-auto-merge\\n" }); return "wrote";',
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("ok");
        },
      }),
    );
    const upstream = await h.client.factoryEnqueueJob({
      prompt: "AUTO_MERGE_UPSTREAM",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: true,
    });
    const upDone = await settled(h, upstream.id);
    expect((upDone.result as { worktree?: unknown }).worktree).toBeUndefined();
    const merge = (
      upDone.result as {
        pipeline?: {
          merge?: { merged?: boolean; cleanedUp?: boolean; targetHead?: string; gitRoot?: string };
        };
      }
    ).pipeline?.merge;
    expect(merge?.merged).toBe(true);
    expect(merge?.cleanedUp).toBe(true);
    expect(merge?.targetHead).toMatch(/^[0-9a-f]{40}$/);
    expect(merge?.gitRoot).toBe(fs.realpathSync(h.repoDir));
    expect(fs.readFileSync(path.join(h.repoDir, "up-merged.txt"), "utf8")).toBe("from-auto-merge\n");

    const laterHead = commitFile(h.repoDir, "after-upstream.txt", "later\n");
    expect(laterHead).not.toBe(merge!.targetHead);

    const byBaseJob = await h.client.factoryEnqueueJob({
      prompt: "CHAIN_BY_BASE_JOB",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      baseJobId: upstream.id,
    });
    const byDependsOn = await h.client.factoryEnqueueJob({
      prompt: "CHAIN_BY_DEPENDS_ON",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      dependsOn: [upstream.id],
    });
    for (const job of [byBaseJob, byDependsOn]) {
      const wt = worktreeOf(await settled(h, job.id));
      expect(wt.baseRef).toBe(merge!.targetHead);
      expect(fs.readFileSync(path.join(wt.path, "up-merged.txt"), "utf8")).toBe("from-auto-merge\n");
      expect(fs.existsSync(path.join(wt.path, "after-upstream.txt"))).toBe(false);
    }
  }, 90_000);

  it.skipIf(!bwrapAvailable)("applies the shard-default bashSandbox to execBash without a conversationId", async () => {
    const h = await startHarness(createModelsFixture({ fast: () => fauxAssistantMessage("ok") }), {
      config: { agents: { sharedDaemon: { bashSandbox: "bwrap" } } },
    });
    const outsideRoot = fs.existsSync("/var/tmp") ? "/var/tmp" : os.homedir();
    const outside = fs.mkdtempSync(path.join(outsideRoot, "pf-w5-outside-"));
    tempDirs.push(outside);
    const inside = await h.client.execBash({ cwd: h.repoDir, command: "echo in > sandbox-in.txt && cat sandbox-in.txt" });
    expect(inside).toMatchObject({ exitCode: 0, output: "in\n" });
    const blocked = await h.client.execBash({ cwd: h.repoDir, command: `echo no > ${outside}/out.txt` });
    expect(blocked.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(outside, "out.txt"))).toBe(false);
  }, 60_000);

  it("strips bashSandbox from external RPC params while internal creates validate it", async () => {
    const h = await startHarness(createModelsFixture({ fast: () => fauxAssistantMessage("ok") }));
    // An untrusted client cannot set (or even trip validation on) the shard sandbox mode.
    const created = await h.client.call<{ id: string }>("conversation.create", {
      id: "sb-rpc",
      cwd: h.repoDir,
      bashSandbox: "not-a-mode",
    });
    expect(created.id).toBe("sb-rpc");
    await expect(
      h.client.call("conversation.configure", { conversationId: "sb-rpc", bashSandbox: "not-a-mode", name: "renamed" }),
    ).resolves.toMatchObject({ name: "renamed" });

    // Internal server code is validated and may set it.
    await expect(
      h.server.createConversation({ id: "sb-internal-bad", cwd: h.repoDir, bashSandbox: "nope" as never }),
    ).rejects.toThrow(/Invalid bashSandbox/);
    const ok = await h.server.createConversation({ id: "sb-internal-ok", cwd: h.repoDir, bashSandbox: "off" });
    expect(ok.id).toBe("sb-internal-ok");
  }, 60_000);
});
