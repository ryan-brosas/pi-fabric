import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { WorktreeManager } from "../src/agents/worktree-manager.js";
import { parseFabricCliArgs } from "../src/cli/args.js";
import { runDaemonCli } from "../src/cli/daemon.js";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { DaemonFactoryStore } from "../src/daemon/factory-store.js";
import { DaemonIndexDb } from "../src/daemon/index-db.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MeshStore } from "../src/mesh/store.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distCliEntry = path.join(repoRoot, "dist", "cli", "index.js");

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
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

function runCliProcess(
  args: string[],
  options: { stdin?: string; env?: Record<string, string>; cwd?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [distCliEntry, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: { ...process.env, ...options.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

describe("pi-fabric CLI argument parsing", () => {
  it("parses Pi-compatible flags, @file attachments, subcommands, and --compat-pi", () => {
    const sub = parseFabricCliArgs(["daemon", "status", "--json"]);
    expect(sub.subcommand).toBe("daemon");
    expect(sub.subcommandArgv).toEqual(["status", "--json"]);

    const print = parseFabricCliArgs([
      "-p",
      "--model",
      "anthropic/claude-sonnet-4-5",
      "--thinking",
      "high",
      "--tools",
      "read,bash",
      "--no-full-code",
      "--read-only",
      "--approval-mode",
      "ask",
      "--max-turns",
      "5",
      "@README.md",
      "explain",
      "this",
    ]);
    expect(print.print).toBe(true);
    expect(print.model).toBe("anthropic/claude-sonnet-4-5");
    expect(print.thinking).toBe("high");
    expect(print.tools).toEqual(["read", "bash"]);
    expect(print.fullCodeMode).toBe(false);
    expect(print.readOnly).toBe(true);
    expect(print.approvalMode).toBe("ask");
    expect(print.maxTurns).toBe(5);
    expect(print.fileAttachments).toEqual(["README.md"]);
    expect(print.promptParts).toEqual(["explain", "this"]);

    const rpc = parseFabricCliArgs(["--mode", "rpc", "-c"]);
    expect(rpc.mode).toBe("rpc");
    expect(rpc.continueLast).toBe(true);

    const compat = parseFabricCliArgs(["--compat-pi", "--resume", "abc123"]);
    expect(compat.compatPi).toBe(true);
    expect(compat.resume).toBe(true);
    expect(compat.resumeTarget).toBe("abc123");

    const thin = parseFabricCliArgs(["--thin-tui", "-c"]);
    expect(thin.thinTui).toBe(true);
    expect(thin.continueLast).toBe(true);
  });
});

describe("pi-fabric CLI end-to-end against shared daemon", () => {
  it("supports daemon status/ls, -p text mode, --mode json, and --mode rpc", async () => {
    const root = makeTempDir("pf-cli-e2e-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "cli-test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 40 }, () => (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
        const last = ctx.messages.at(-1);
        const text =
          typeof last?.content === "string"
            ? last.content
            : Array.isArray(last?.content)
              ? last.content
                  .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
                  .map((b) => b.text)
                  .join("")
              : "";
        return fauxAssistantMessage(`cli-reply:${text}`);
      }),
    );

    // Note: let server use the real dist build hash so dist/cli/index.js finds owner.json automatically.
    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      maxShards: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "cli-test",
          name: "CLI Test",
          key: "offline/cli-test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "cli-test" }),
    });
    cleanups.push(() => server.close());

    const pathFlags = ["--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir];

    // 1. `pi-fabric daemon status --json`
    const statusRes = await runCliProcess(["daemon", "status", "--json", ...pathFlags]);
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.running).toBe(true);
    expect(statusJson.pid).toBe(process.pid);

    // 2. `pi-fabric -p` streaming text mode
    const printRes = await runCliProcess([
      "-p",
      "--cwd",
      workDir,
      "--session",
      "cli-session-1",
      ...pathFlags,
      "hello",
      "cli",
    ]);
    expect(printRes.code).toBe(0);
    expect(printRes.stdout.trim()).toBe("cli-reply:hello cli");

    // 3. `pi-fabric daemon ls --json` sees the conversation created by `-p`
    const lsRes = await runCliProcess(["daemon", "ls", "--json", ...pathFlags]);
    expect(lsRes.code).toBe(0);
    const lsJson = JSON.parse(lsRes.stdout) as Array<{ id: string }>;
    expect(lsJson.some((c) => c.id === "cli-session-1")).toBe(true);

    // 4. `pi-fabric --mode json`
    const jsonRes = await runCliProcess([
      "--mode",
      "json",
      "--cwd",
      workDir,
      "--session",
      "cli-session-2",
      ...pathFlags,
      "json ping",
    ]);
    expect(jsonRes.code).toBe(0);
    const events = jsonRes.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type?: string; kind?: string; text?: string });
    expect(events.some((e) => e.type === "session")).toBe(true);
    expect(events.some((e) => e.kind === "submission_settled" && e.text === "cli-reply:json ping")).toBe(true);

    // 5. `pi-fabric --mode rpc`
    const rpcInput = [
      JSON.stringify({ id: "1", type: "get_state" }),
      JSON.stringify({ id: "2", type: "bash", command: "echo rpc-bash-42" }),
      JSON.stringify({ id: "3", type: "get_available_models" }),
    ].join("\n") + "\n";
    const rpcRes = await runCliProcess(["--mode", "rpc", "--cwd", workDir, ...pathFlags], { stdin: rpcInput });
    expect(rpcRes.code).toBe(0);
    const rpcLines = rpcRes.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id?: string; command?: string; success?: boolean; data?: Record<string, unknown> });
    expect(rpcLines.find((r) => r.id === "1")?.success).toBe(true);
    const bashReply = rpcLines.find((r) => r.id === "2");
    expect(bashReply?.success).toBe(true);
    expect(String(bashReply?.data?.output ?? "")).toContain("rpc-bash-42");
    const modelsReply = rpcLines.find((r) => r.id === "3");
    expect(modelsReply?.success).toBe(true);
    expect(Array.isArray(modelsReply?.data?.models)).toBe(true);

    // 6. `pi-fabric daemon abort <id>` & `daemon abort --all`
    const abortOne = await runCliProcess(["daemon", "abort", "cli-session-1", "--json", ...pathFlags]);
    expect(abortOne.code, abortOne.stderr).toBe(0);
    expect(JSON.parse(abortOne.stdout).aborted).toEqual(["cli-session-1"]);

    const abortAll = await runCliProcess(["daemon", "abort", "--all", "--json", ...pathFlags]);
    expect(abortAll.code, abortAll.stderr).toBe(0);
    expect(Array.isArray(JSON.parse(abortAll.stdout).aborted)).toBe(true);
  });

  it("spawns, inspects, and gracefully stops a real detached daemon process via CLI", async () => {
    const root = makeTempDir("pf-cli-real-daemon-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });
    const pathFlags = ["--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir];

    // Before start: status reports running: false.
    const before = await runCliProcess(["daemon", "status", "--json", ...pathFlags]);
    expect(before.code).toBe(0);
    expect(JSON.parse(before.stdout).running).toBe(false);

    // Start detached real Node 24 daemon via `pi-fabric daemon start`.
    const started = await runCliProcess(["daemon", "start", "--json", "--idle-exit-ms", "0", ...pathFlags]);
    expect(started.code, started.stderr).toBe(0);
    const startJson = JSON.parse(started.stdout);
    expect(startJson.running).toBe(true);
    expect(startJson.pid).toBeGreaterThan(0);

    try {
      const status = await runCliProcess(["daemon", "status", "--json", ...pathFlags]);
      expect(status.code, status.stderr).toBe(0);
      const statusJson = JSON.parse(status.stdout);
      expect(statusJson.running).toBe(true);
      expect(statusJson.pid).toBe(startJson.pid);
    } finally {
      const stopped = await runCliProcess(["daemon", "stop", "--json", ...pathFlags]);
      expect(stopped.code, stopped.stderr).toBe(0);
      expect(JSON.parse(stopped.stdout).stopped).toBe(true);
    }

    await new Promise((r) => setTimeout(r, 200));
    const after = await runCliProcess(["daemon", "status", "--json", ...pathFlags]);
    expect(after.code).toBe(0);
    expect(JSON.parse(after.stdout).running).toBe(false);
  });
});

describe("pi-fabric CLI regressions", () => {
  const isolatedFlags = (): string[] => {
    const root = makeTempDir("pf-cli-flags-");
    return [
      "--agent-dir",
      path.join(root, "agent"),
      "--runtime-dir",
      path.join(root, "run"),
      "--state-dir",
      path.join(root, "state"),
    ];
  };

  it("exits 0 when the stdout consumer closes early (EPIPE)", async () => {
    const child = spawn(process.execPath, [distCliEntry, "daemon", "status", "--json", ...isolatedFlags()], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    child.stdout.destroy();
    child.stderr.resume();
    const { code, signal } = await closed;
    expect(signal).toBeNull();
    expect(code).toBe(0);
  });

  it.each(["true", "false"])("accepts --bridge-pi-extensions %s", async (value) => {
    const res = await runCliProcess(["daemon", "status", "--json", "--bridge-pi-extensions", value, ...isolatedFlags()]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).running).toBe(false);
  });

  it.each(["maybe", "1", ""])("rejects invalid --bridge-pi-extensions value %j", async (value) => {
    const res = await runCliProcess(["daemon", "status", "--json", "--bridge-pi-extensions", value, ...isolatedFlags()]);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("Invalid --bridge-pi-extensions value");
  });

  it("daemon abort --all aborts conversations parked in waiting (approval) status", async () => {
    const root = makeTempDir("pf-cli-abort-waiting-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });
    const targetFile = path.join(workDir, "note.txt");

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "cli-test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 20 }, () => (ctx: { messages: Array<{ role?: string }> }) =>
        ctx.messages.at(-1)?.role === "toolResult"
          ? fauxAssistantMessage("after-tool")
          : fauxAssistantMessage([fauxToolCall("write", { path: targetFile, content: "mutated" })], {
              stopReason: "toolUse",
            }),
      ),
    );

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "cli-test",
          name: "CLI Test",
          key: "offline/cli-test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "cli-test" }),
    });
    cleanups.push(() => server.close());

    const pathFlags = ["--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir];
    const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir });
    if (!client) throw new Error("Failed to connect to test daemon");
    cleanups.push(() => client.close());

    const conv = await client.createConversation({ cwd: workDir, fullCodeMode: false, approvalMode: "ask" });
    let approvalRequests = 0;
    const watch = await client.watch(
      { conversationId: conv.id },
      {
        onApprovalRequest: () => {
          approvalRequests++;
        },
      },
    );
    cleanups.push(() => watch.stop());
    await client.submit({ conversationId: conv.id, content: "try-write" });
    await vi.waitFor(() => expect(approvalRequests).toBeGreaterThan(0), { timeout: 10_000 });

    const statusOf = async (): Promise<string | undefined> =>
      (await client.listConversations({ limit: 50 })).conversations.find((c) => c.id === conv.id)?.status;
    await vi.waitFor(async () => expect(await statusOf()).toBe("waiting"), { timeout: 10_000 });

    const res = await runCliProcess(["daemon", "abort", "--all", "--json", ...pathFlags]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).aborted).toContain(conv.id);
    await vi.waitFor(async () => expect(await statusOf()).not.toBe("waiting"), { timeout: 10_000 });
    expect(fs.existsSync(targetFile)).toBe(false);
  });

  it("exposes daemon status Factory line and daemon gc/jobs/schedules/actors CLI subcommands", async () => {
    const root = makeTempDir("pf-cli-factory-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "cli-test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ok")));

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "cli-test",
          name: "CLI Test",
          key: "offline/cli-test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "cli-test" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir });
    if (!client) throw new Error("Failed to connect to test daemon");
    cleanups.push(() => client.close());

    const job = await client.factoryEnqueueJob({ prompt: "cli-job", cwd: workDir });
    const sched = await client.factoryUpsertSchedule({
      name: "cli-sched",
      kind: "interval",
      intervalMs: 60_000,
      payload: { prompt: "tick" },
      cwd: workDir,
    });
    const actor = await client.factoryUpsertActor({
      name: "cli-actor",
      cwd: workDir,
      definition: { instructions: "Help.", topics: ["build.*"] },
    });

    const pathFlags = ["--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir];
    const textStatus = await runCliProcess(["daemon", "status", ...pathFlags]);
    expect(textStatus.code, textStatus.stderr).toBe(0);
    expect(textStatus.stdout).toContain("Factory:");

    const jobsRes = await runCliProcess(["daemon", "jobs", "--json", ...pathFlags]);
    expect(jobsRes.code, jobsRes.stderr).toBe(0);
    expect(JSON.parse(jobsRes.stdout).some((j: { id: string }) => j.id === job.id)).toBe(true);

    const schedulesRes = await runCliProcess(["daemon", "schedules", "--json", ...pathFlags]);
    expect(schedulesRes.code, schedulesRes.stderr).toBe(0);
    expect(JSON.parse(schedulesRes.stdout).some((s: { id: string }) => s.id === sched.id)).toBe(true);

    const actorsRes = await runCliProcess(["daemon", "actors", "--json", "--cwd", workDir, ...pathFlags]);
    expect(actorsRes.code, actorsRes.stderr).toBe(0);
    expect(JSON.parse(actorsRes.stdout).some((a: { id: string }) => a.id === actor.id)).toBe(true);

    const gcRes = await runCliProcess(["daemon", "gc", "--dry-run", "--json", ...pathFlags]);
    expect(gcRes.code, gcRes.stderr).toBe(0);
    expect(JSON.parse(gcRes.stdout)).toMatchObject({ dryRun: true });
  });

  it("wires widget metrics, DAG job enqueue, and parked-worktree / closed-breaker GC", async () => {
    const root = makeTempDir("pf-cli-w3-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "wave3\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    // Seed one terminal conversation with a live git worktree on disk (simulating a parked merge)
    // and one stale closed non-global breaker + preserved global breaker before daemon start.
    const wtManager = new WorktreeManager();
    const parkedLease = await wtManager.create("parked-conv-1", repoDir, "parked", true);
    const oldUpdatedAt = Date.now() - 40 * 24 * 60 * 60 * 1000;

    const seedIndex = await DaemonIndexDb.open(path.join(stateDir, "index.sqlite"));
    seedIndex.upsert({
      id: "parked-conv-1",
      shardId: 0,
      durableId: "dur-parked-1",
      kind: "agent",
      name: "parked-agent",
      cwd: repoDir,
      status: "failed",
      fullCodeMode: false,
      turns: 1,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      lastError: "post_merge_verify_failed",
      worktree: {
        gitRoot: parkedLease.gitRoot,
        path: parkedLease.path,
        cwd: parkedLease.cwd,
        branch: parkedLease.branch,
        ...(parkedLease.baseRef ? { baseRef: parkedLease.baseRef } : {}),
        backend: "git",
      },
      createdAt: oldUpdatedAt,
      updatedAt: oldUpdatedAt,
    });
    seedIndex.close();

    const seedFactory = await DaemonFactoryStore.open(path.join(stateDir, "factory.sqlite"));
    const breakerPolicy = {
      maxConsecutiveFailures: 3,
      maxWindowSpendUsd: 50,
      spendWindowMs: 60_000,
      maxTriggersPerWindow: 20,
      triggerWindowMs: 60_000,
      cooldownMs: 60_000,
    };
    seedFactory.recordTriggerOutcome("schedule:stale-s", "completed", breakerPolicy, oldUpdatedAt);
    seedFactory.recordTriggerOutcome("global", "completed", breakerPolicy, oldUpdatedAt);
    seedFactory.close();

    const captureCli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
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
    };

    const pathFlags = [
      "--agent-dir", agentDir,
      "--runtime-dir", runtimeDir,
      "--state-dir", stateDir,
      "--cwd", repoDir,
    ];

    // Stopped daemon widget snapshot returns zeroed Wave 3 fields cleanly.
    const stoppedWidget = await captureCli(["widget", "--json", ...pathFlags]);
    expect(stoppedWidget.code).toBe(0);
    expect(JSON.parse(stoppedWidget.stdout)).toMatchObject({
      running: false,
      openBreakers: 0,
      rollingSpendUsd: 0,
      parkedWorktrees: 0,
      waitingDepsJobs: 0,
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
    });
    cleanups.push(() => server.close());

    // Enqueue root job directly and dependent job via CLI --depends-on + --on-dep-failure.
    const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir });
    if (!client) throw new Error("Failed to connect");
    cleanups.push(() => client.close());

    const upstreamJob = await client.factoryEnqueueJob({
      prompt: "upstream root",
      cwd: repoDir,
      runAt: Date.now() + 3_600_000,
    });

    const depRes = await captureCli([
      "jobs",
      "enqueue",
      "downstream child",
      "--depends-on",
      upstreamJob.id,
      "--on-dep-failure",
      "skip",
      "--json",
      ...pathFlags,
    ]);
    expect(depRes.code, depRes.stderr).toBe(0);
    const depJob = JSON.parse(depRes.stdout) as { id: string; status: string; dependsOn?: string[]; onDependencyFailure?: string };
    expect(depJob.status).toBe("WaitingDeps");
    expect(depJob.dependsOn).toEqual([upstreamJob.id]);
    expect(depJob.onDependencyFailure).toBe("skip");

    await expect(
      runDaemonCli(["jobs", "enqueue", "bad", "--on-dep-failure", "bogus", ...pathFlags]),
    ).rejects.toThrow("Invalid --on-dep-failure");

    const liveWidget = await captureCli(["widget", "--json", ...pathFlags]);
    expect(liveWidget.code).toBe(0);
    expect(JSON.parse(liveWidget.stdout)).toMatchObject({
      running: true,
      openBreakers: 0,
      parkedWorktrees: 1,
      waitingDepsJobs: 1,
    });

    // Dry-run GC reports 1 parked worktree and 1 stale closed non-global breaker without deleting them.
    const gcDry = await captureCli([
      "gc",
      "--dry-run",
      "--older-than-days",
      "1",
      "--prune-parked-worktrees",
      "--prune-closed-breakers",
      "--json",
      ...pathFlags,
    ]);
    expect(gcDry.code, gcDry.stderr).toBe(0);
    expect(JSON.parse(gcDry.stdout)).toMatchObject({
      dryRun: true,
      prunedConversations: 1,
      prunedParkedWorktrees: 1,
      prunedClosedBreakers: 1,
    });
    expect(fs.existsSync(parkedLease.path)).toBe(true);

    // Real GC prunes the parked worktree BEFORE pruning the terminal row, and preserves "global" breaker.
    const gcRun = await captureCli([
      "gc",
      "--older-than-days",
      "1",
      "--prune-parked-worktrees",
      "--prune-closed-breakers",
      "--json",
      ...pathFlags,
    ]);
    expect(gcRun.code, gcRun.stderr).toBe(0);
    expect(JSON.parse(gcRun.stdout)).toMatchObject({
      dryRun: false,
      prunedConversations: 1,
      prunedParkedWorktrees: 1,
      prunedClosedBreakers: 1,
    });
    expect(fs.existsSync(parkedLease.path)).toBe(false);

    const statusAfter = await server.status();
    expect(statusAfter.factory?.parkedWorktrees).toBe(0);
    const remainingBreakers = await client.factoryListBreakers();
    expect(remainingBreakers.some((b) => b.scopeKey === "global")).toBe(true);
    expect(remainingBreakers.some((b) => b.scopeKey === "schedule:stale-s")).toBe(false);
  });

  it("documents Wave 4 daemon subcommands/flags and validates parked, worktree, schedules, and actors options", async () => {
    const captureCli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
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
    };

    const helpRes = await captureCli(["--help"]);
    expect(helpRes.code).toBe(0);
    for (const token of [
      "parked",
      "worktree",
      "jobs",
      "schedules",
      "actors",
      "--cascade",
      "--delete-branch",
      "--cron",
      "--every",
      "--at",
      "--prompt",
      "--task",
      "--model",
      "--thinking",
      "--system-prompt",
      "--topics",
      "--timeout-ms",
      "--enabled",
      "--disabled",
      "--data",
    ]) {
      expect(helpRes.stdout).toContain(token);
    }

    // Parked arg validation and stopped-daemon behavior.
    const parkedBadArgs = await captureCli(["parked", "unexpected"]);
    expect(parkedBadArgs.code).toBe(2);
    expect(parkedBadArgs.stderr).toContain("Usage: pi-fabric daemon parked");

    const parkedStopped = await captureCli(["parked", "--all", "--json", ...isolatedFlags()]);
    expect(parkedStopped.code).toBe(0);
    expect(JSON.parse(parkedStopped.stdout)).toEqual([]);

    // Worktree usage validation.
    expect((await captureCli(["worktree", "bogus", "conv-1"])).code).toBe(2);
    expect((await captureCli(["worktree", "diff"])).code).toBe(2);
    expect((await captureCli(["worktree", "merge"])).code).toBe(2);
    expect((await captureCli(["worktree", "cleanup"])).code).toBe(2);

    // Flag parsing validation.
    await expect(runDaemonCli(["actors", "upsert", "a1", "--thinking", "bogus"])).rejects.toThrow("Invalid --thinking value");
    await expect(runDaemonCli(["schedules", "upsert", "s1", "--every", "0"])).rejects.toThrow("Invalid --every value");
    await expect(runDaemonCli(["actors", "ask", "a1", "hi", "--timeout-ms", "-1"])).rejects.toThrow("Invalid --timeout-ms value");
    await expect(runDaemonCli(["schedules", "upsert", "s1", "--at", "not-a-date"])).rejects.toThrow("Invalid --at value");
    await expect(runDaemonCli(["actors", "tell", "a1", "hi", "--data", "{bad"])).rejects.toThrow("Invalid --data JSON");
    await expect(runDaemonCli(["actors", "upsert", "a1", "--enabled", "--disabled"])).rejects.toThrow(
      "Cannot combine --enabled and --disabled",
    );

    // Subcommand argument validation.
    await expect(runDaemonCli(["schedules", "upsert", "s1", "--prompt", "hi"])).rejects.toThrow(
      "exactly one of --cron, --every, or --at",
    );
    await expect(
      runDaemonCli(["schedules", "upsert", "s1", "--cron", "* * * * *", "--every", "60000", "--prompt", "hi"]),
    ).rejects.toThrow("exactly one of --cron, --every, or --at");
    await expect(runDaemonCli(["schedules", "upsert", "s1", "--cron", "* * * * *"])).rejects.toThrow(
      "non-empty --prompt or --task",
    );
    await expect(
      runDaemonCli(["schedules", "upsert", "s1", "--cron", "* * * * *", "--prompt", "hi", "--task", "there"]),
    ).rejects.toThrow("either --prompt or --task");
    await expect(runDaemonCli(["actors", "upsert", "a1"])).rejects.toThrow("non-empty --system-prompt");

    // Status RSS backpressure warning + parked human output formatting via mocked client.
    const fakeClient = {
      status: async () => ({
        pid: 4242,
        protocolVersion: 1 as const,
        buildHash: "test",
        socketPath: "/tmp/d.sock",
        stateDir: "/tmp/state",
        startedAt: Date.now() - 5_000,
        uptimeMs: 5_000,
        connectedClients: 1,
        maxShards: 2,
        totalConversations: 1,
        activeConversations: 0,
        totalRssBytes: 600 * 1024 * 1024,
        shards: [],
        factory: {
          jobs: {
            WaitingDeps: 0,
            Queued: 0,
            Claimed: 0,
            Running: 0,
            Completed: 0,
            RetryWait: 0,
            DeadLetter: 0,
            Cancelled: 0,
          },
          totalJobs: 0,
          activeJobs: 0,
          schedules: 0,
          enabledSchedules: 0,
          actors: 0,
          enabledActors: 0,
          pins: 0,
          maxConcurrent: 2,
          rssBytes: 600 * 1024 * 1024,
          rssLimitBytes: 512 * 1024 * 1024,
          rssBackpressure: true,
        },
      }),
      factoryListParkedWorktrees: async (params: { includeUnparked?: boolean }) => ({
        worktrees: [
          {
            conversationId: "conv-parked-1",
            jobId: "job-parked-1",
            name: "agent-1",
            kind: "agent" as const,
            status: "failed" as const,
            cwd: "/tmp/repo",
            worktree: {
              gitRoot: "/tmp/repo",
              path: "/tmp/repo/.wt/conv-parked-1",
              cwd: "/tmp/repo/.wt/conv-parked-1",
              branch: "agent/conv-parked-1",
              baseRef: "main",
              parkReason: "conflicts" as const,
              parkedAt: 1_700_000_000_000,
            },
            existsOnDisk: Boolean(params.includeUnparked),
            updatedAt: 1_700_000_000_000,
          },
        ],
      }),
      close: () => {},
    } as unknown as FabricDaemonClient;
    vi.spyOn(FabricDaemonClient, "connectExisting").mockResolvedValue(fakeClient);

    const statusWarn = await captureCli(["status", ...isolatedFlags()]);
    expect(statusWarn.code).toBe(0);
    expect(statusWarn.stdout).toContain("RSS backpressure");
    expect(statusWarn.stdout).toContain("600.0 MiB");
    expect(statusWarn.stdout).toContain("512.0 MiB");

    const parkedHuman = await captureCli(["parked", ...isolatedFlags()]);
    expect(parkedHuman.code).toBe(0);
    expect(parkedHuman.stdout).toContain("conv-parked-1");
    expect(parkedHuman.stdout).toContain("job=job-parked-1");
    expect(parkedHuman.stdout).toContain("reason=conflicts");
    expect(parkedHuman.stdout).toContain("branch=agent/conv-parked-1");
    expect(parkedHuman.stdout).toContain("base=main");
    expect(parkedHuman.stdout).toContain("parkedAt=2023-11-14T22:13:20.000Z");
    expect(parkedHuman.stdout).toContain("path=/tmp/repo/.wt/conv-parked-1");
    expect(parkedHuman.stdout).toContain("[missing]");
  });

  it("executes jobs get|retry|cancel, schedules upsert|delete, actors upsert|get|delete|tell|ask, and worktree diff|merge|cleanup live", async () => {
    const root = makeTempDir("pf-cli-w4-live-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "base\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "cli-test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 20 }, () => () => fauxAssistantMessage("actor-live-ok")));

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "cli-test",
          name: "CLI Test",
          key: "offline/cli-test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "cli-test" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir });
    if (!client) throw new Error("Failed to connect to test daemon");
    cleanups.push(() => client.close());

    const pathFlags = ["--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir];

    // 1. jobs get | cancel | retry
    const futureJob = await client.factoryEnqueueJob({
      prompt: "future-job",
      cwd: repoDir,
      runAt: Date.now() + 3_600_000,
    });

    const jobGetRes = await runCliProcess(["daemon", "jobs", "get", futureJob.id, "--json", ...pathFlags]);
    expect(jobGetRes.code, jobGetRes.stderr).toBe(0);
    expect(JSON.parse(jobGetRes.stdout)).toMatchObject({ id: futureJob.id, status: "Queued" });

    const jobGetMissing = await runCliProcess(["daemon", "jobs", "get", "missing-job-id", ...pathFlags]);
    expect(jobGetMissing.code).not.toBe(0);
    expect(jobGetMissing.stderr).toContain("Factory job not found");

    const jobCancelRes = await runCliProcess(["daemon", "jobs", "cancel", futureJob.id, "--json", ...pathFlags]);
    expect(jobCancelRes.code, jobCancelRes.stderr).toBe(0);
    expect(JSON.parse(jobCancelRes.stdout)).toMatchObject({ id: futureJob.id, status: "Cancelled" });

    const jobRetryRes = await runCliProcess(["daemon", "jobs", "retry", futureJob.id, "--json", ...pathFlags]);
    expect(jobRetryRes.code, jobRetryRes.stderr).toBe(0);
    expect(JSON.parse(jobRetryRes.stdout)).toMatchObject({ id: futureJob.id, status: "Queued", attempts: 0 });

    // Cancel again so the worker doesn't consume it while testing actors.
    await client.factoryCancelJob(futureJob.id);

    // 2. schedules upsert (--cron / --every / --at) | delete
    const schedCron = await runCliProcess([
      "daemon",
      "schedules",
      "upsert",
      "sched-cron-1",
      "--cron",
      "*/5 * * * *",
      "--prompt",
      "cron tick",
      "--pool",
      "ops",
      "--cwd",
      repoDir,
      "--disabled",
      "--json",
      ...pathFlags,
    ]);
    expect(schedCron.code, schedCron.stderr).toBe(0);
    expect(JSON.parse(schedCron.stdout)).toMatchObject({
      id: "sched-cron-1",
      kind: "cron",
      cronExpr: "*/5 * * * *",
      jobKind: "prompt",
      pool: "ops",
      enabled: false,
    });

    const schedEvery = await runCliProcess([
      "daemon",
      "schedules",
      "upsert",
      "sched-every-1",
      "--every",
      "60000",
      "--task",
      "periodic agent task",
      "--cwd",
      repoDir,
      "--disabled",
      "--json",
      ...pathFlags,
    ]);
    expect(schedEvery.code, schedEvery.stderr).toBe(0);
    expect(JSON.parse(schedEvery.stdout)).toMatchObject({
      id: "sched-every-1",
      kind: "interval",
      intervalMs: 60_000,
      jobKind: "agent",
      enabled: false,
    });

    const schedAt = await runCliProcess([
      "daemon",
      "schedules",
      "upsert",
      "sched-at-1",
      "--at",
      "2030-01-01T00:00:00Z",
      "--prompt",
      "one shot",
      "--cwd",
      repoDir,
      "--disabled",
      "--json",
      ...pathFlags,
    ]);
    expect(schedAt.code, schedAt.stderr).toBe(0);
    expect(JSON.parse(schedAt.stdout)).toMatchObject({
      id: "sched-at-1",
      kind: "once",
      runAt: Date.parse("2030-01-01T00:00:00Z"),
      enabled: false,
    });

    const schedDel = await runCliProcess(["daemon", "schedules", "delete", "sched-cron-1", "--json", ...pathFlags]);
    expect(schedDel.code, schedDel.stderr).toBe(0);
    expect(JSON.parse(schedDel.stdout)).toEqual({ deleted: true });

    // 3. actors upsert | get | tell | ask | delete
    const actorUpsert = await runCliProcess([
      "daemon",
      "actors",
      "upsert",
      "watcher",
      "--system-prompt",
      "Monitor repo builds",
      "--model",
      "offline/cli-test",
      "--thinking",
      "high",
      "--topics",
      "build.fail,build.pass",
      "--topics",
      "deploy",
      "--cwd",
      repoDir,
      "--enabled",
      "--json",
      ...pathFlags,
    ]);
    expect(actorUpsert.code, actorUpsert.stderr).toBe(0);
    const actorJson = JSON.parse(actorUpsert.stdout) as {
      id: string;
      name: string;
      enabled: boolean;
      definition: { instructions: string; model?: string; thinking?: string; topics?: string[] };
    };
    expect(actorJson.name).toBe("watcher");
    expect(actorJson.enabled).toBe(true);
    expect(actorJson.definition).toMatchObject({
      instructions: "Monitor repo builds",
      model: "offline/cli-test",
      thinking: "high",
      topics: ["build.fail", "build.pass", "deploy"],
    });

    const actorGet = await runCliProcess([
      "daemon",
      "actors",
      "get",
      "watcher",
      "--cwd",
      repoDir,
      "--json",
      ...pathFlags,
    ]);
    expect(actorGet.code, actorGet.stderr).toBe(0);
    expect(JSON.parse(actorGet.stdout)).toMatchObject({ id: actorJson.id, name: "watcher" });

    const actorMissing = await runCliProcess(["daemon", "actors", "get", "no-such-actor", "--cwd", repoDir, ...pathFlags]);
    expect(actorMissing.code).not.toBe(0);
    expect(actorMissing.stderr).toContain("Factory actor not found");

    const actorTell = await runCliProcess([
      "daemon",
      "actors",
      "tell",
      "watcher",
      "build",
      "42",
      "--data",
      '{"status":"ok"}',
      "--cwd",
      repoDir,
      "--json",
      ...pathFlags,
    ]);
    expect(actorTell.code, actorTell.stderr).toBe(0);
    expect(JSON.parse(actorTell.stdout)).toMatchObject({
      actor: { id: actorJson.id },
      job: { kind: "actor_turn" },
    });

    const actorAsk = await runCliProcess([
      "daemon",
      "actors",
      "ask",
      "watcher",
      "ping",
      "--timeout-ms",
      "10000",
      "--data",
      '{"ping":1}',
      "--cwd",
      repoDir,
      "--json",
      ...pathFlags,
    ]);
    expect(actorAsk.code, actorAsk.stderr).toBe(0);
    expect(JSON.parse(actorAsk.stdout)).toMatchObject({
      actor: { id: actorJson.id },
      job: { status: "Completed" },
    });

    const actorDel = await runCliProcess([
      "daemon",
      "actors",
      "delete",
      "watcher",
      "--cwd",
      repoDir,
      "--json",
      ...pathFlags,
    ]);
    expect(actorDel.code, actorDel.stderr).toBe(0);
    expect(JSON.parse(actorDel.stdout)).toEqual({ deleted: true });

    // 4. worktree diff | merge | cleanup
    const wtManager = new WorktreeManager();
    const lease1 = await wtManager.create("wt-conv-merge", repoDir, "wt-merge", true);
    fs.writeFileSync(path.join(lease1.path, "feature.txt"), "hello-worktree\n", "utf8");
    execFileSync("git", ["add", "feature.txt"], { cwd: lease1.path, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feature"], { cwd: lease1.path, stdio: "ignore" });

    await client.createConversation({
      id: "wt-conv-merge",
      cwd: lease1.cwd,
      worktree: {
        gitRoot: lease1.gitRoot,
        path: lease1.path,
        cwd: lease1.cwd,
        branch: lease1.branch,
        ...(lease1.baseRef ? { baseRef: lease1.baseRef } : {}),
        backend: "git",
      },
    });

    const wtDiff = await runCliProcess(["daemon", "worktree", "diff", "wt-conv-merge", "--json", ...pathFlags]);
    expect(wtDiff.code, wtDiff.stderr).toBe(0);
    const wtDiffJson = JSON.parse(wtDiff.stdout) as { changedFiles: string[]; patch: string };
    expect(wtDiffJson.changedFiles).toContain("feature.txt");
    expect(wtDiffJson.patch).toContain("hello-worktree");

    const wtMerge = await runCliProcess([
      "daemon",
      "worktree",
      "merge",
      "wt-conv-merge",
      "--cleanup",
      "--delete-branch",
      "--json",
      ...pathFlags,
    ]);
    expect(wtMerge.code, wtMerge.stderr).toBe(0);
    expect(JSON.parse(wtMerge.stdout)).toMatchObject({ merged: true, cleanedUp: true });
    expect(fs.readFileSync(path.join(repoDir, "feature.txt"), "utf8").trim()).toBe("hello-worktree");

    const lease2 = await wtManager.create("wt-conv-cleanup", repoDir, "wt-clean", true);
    fs.writeFileSync(path.join(lease2.path, "scratch.txt"), "discard\n", "utf8");
    await client.createConversation({
      id: "wt-conv-cleanup",
      cwd: lease2.cwd,
      worktree: {
        gitRoot: lease2.gitRoot,
        path: lease2.path,
        cwd: lease2.cwd,
        branch: lease2.branch,
        ...(lease2.baseRef ? { baseRef: lease2.baseRef } : {}),
        backend: "git",
      },
    });
    expect(fs.existsSync(lease2.path)).toBe(true);

    const wtCleanup = await runCliProcess([
      "daemon",
      "worktree",
      "cleanup",
      "wt-conv-cleanup",
      "--delete-branch",
      "--json",
      ...pathFlags,
    ]);
    expect(wtCleanup.code, wtCleanup.stderr).toBe(0);
    expect(JSON.parse(wtCleanup.stdout)).toEqual({ cleanedUp: true });
    expect(fs.existsSync(lease2.path)).toBe(false);
  });

  it("supports daemon parked --json and daemon jobs retry <id> --cascade --json against a live daemon", async () => {
    const root = makeTempDir("pf-cli-w4-live-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "cli-w4@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "CLI W4 Test"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "conflict.txt"), "base\n", "utf8");
    execFileSync("git", ["add", "conflict.txt"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const wtManager = new WorktreeManager();
    const parkedLease = await wtManager.create("wt-cli-parked", repoDir, "wt-cli-parked", true);
    fs.writeFileSync(path.join(parkedLease.path, "conflict.txt"), "wt-side\n", "utf8");
    execFileSync("git", ["add", "conflict.txt"], { cwd: parkedLease.path, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "wt conflict"], { cwd: parkedLease.path, stdio: "ignore" });

    fs.writeFileSync(path.join(repoDir, "conflict.txt"), "main-side\n", "utf8");
    execFileSync("git", ["add", "conflict.txt"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "main conflict"], { cwd: repoDir, stdio: "ignore" });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "cli-test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 12 }, () => () => fauxAssistantMessage("cascade-ok")));

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "cli-test",
          name: "CLI Test",
          key: "offline/cli-test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "cli-test" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    await client!.createConversation({
      id: "wt-cli-parked",
      kind: "agent",
      name: "cli-parked-conv",
      cwd: parkedLease.cwd,
      worktree: {
        gitRoot: parkedLease.gitRoot,
        path: parkedLease.path,
        cwd: parkedLease.cwd,
        branch: parkedLease.branch,
        ...(parkedLease.baseRef ? { baseRef: parkedLease.baseRef } : {}),
        backend: "git",
      },
    });
    const mergeRes = await server.mergeConversation("wt-cli-parked", { strategy: "merge", cleanup: false });
    expect(mergeRes.parked).toBe(true);
    expect(mergeRes.parkReason).toBe("conflicts");

    const pathFlags = ["--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir];
    const parkedRes = await runCliProcess(["daemon", "parked", "--json", ...pathFlags]);
    expect(parkedRes.code, parkedRes.stderr).toBe(0);
    const parkedJson = JSON.parse(parkedRes.stdout) as Array<{
      conversationId: string;
      existsOnDisk: boolean;
      worktree: { parkReason?: string; parkedAt?: number };
    }>;
    expect(parkedJson).toHaveLength(1);
    expect(parkedJson[0]).toMatchObject({
      conversationId: "wt-cli-parked",
      existsOnDisk: true,
      worktree: { parkReason: "conflicts" },
    });
    expect(typeof parkedJson[0]?.worktree.parkedAt).toBe("number");

    const rootJob = await client!.factoryEnqueueJob({
      prompt: "cli-cascade-root",
      cwd: repoDir,
      worktree: false,
      runAt: Date.now() + 3_600_000,
    });
    const childFail = await client!.factoryEnqueueJob({
      prompt: "cli-cascade-fail",
      cwd: repoDir,
      worktree: false,
      dependsOn: [rootJob.id],
      onDependencyFailure: "fail",
    });
    const childBlock = await client!.factoryEnqueueJob({
      prompt: "cli-cascade-block",
      cwd: repoDir,
      worktree: false,
      dependsOn: [rootJob.id],
      onDependencyFailure: "block",
    });

    await client!.factoryCancelJob(rootJob.id);
    expect((await client!.factoryGetJob(childFail.id))?.status).toBe("DeadLetter");
    expect((await client!.factoryGetJob(childBlock.id))?.status).toBe("Cancelled");

    const cascadeRes = await runCliProcess([
      "daemon",
      "jobs",
      "retry",
      rootJob.id,
      "--cascade",
      "--json",
      ...pathFlags,
    ]);
    expect(cascadeRes.code, cascadeRes.stderr).toBe(0);
    const cascadeJson = JSON.parse(cascadeRes.stdout) as {
      id: string;
      status: string;
      retriedDescendants?: string[];
    };
    expect(cascadeJson.id).toBe(rootJob.id);
    expect(cascadeJson.status).toBe("Queued");
    expect(cascadeJson.retriedDescendants).toEqual(expect.arrayContaining([childFail.id, childBlock.id]));
  });
});

describe("daemon CLI chaining, rebase, failover and skill flags", () => {
  const mockClient = () => {
    const client = {
      factoryEnqueueJob: vi.fn(async () => ({ id: "job-1", status: "Queued", pool: "default" })),
      mergeConversation: vi.fn(async () => ({ merged: true })),
      factoryMergeJob: vi.fn(async () => ({ merged: true })),
      close: vi.fn(),
    };
    vi.spyOn(FabricDaemonClient, "connectExisting").mockResolvedValue(client as unknown as FabricDaemonClient);
    vi.spyOn(process.stdout, "write").mockImplementation((() => true) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
    return client;
  };

  it("forwards enqueue chaining, worktree, auto-merge, failover and skill flags", async () => {
    const client = mockClient();
    const code = await runDaemonCli([
      "jobs", "enqueue", "do it",
      "--base-ref", "origin/main", "--base-job", "job-0", "--no-chain-worktree",
      "--worktree", "--auto-merge", "--no-auto-rebase",
      "--model", "anthropic/claude-x", "--thinking", "high",
      "--fallback-model", "a/b", "--fallback-model", "c/d",
      "--skill", "s1", "--skill", "s2", "--json",
    ]);
    expect(code).toBe(0);
    expect(client.factoryEnqueueJob).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "do it",
        baseRef: "origin/main",
        baseJobId: "job-0",
        chainWorktree: false,
        worktree: true,
        autoMerge: { autoRebase: false },
        model: "anthropic/claude-x",
        thinking: "high",
        fallbackModels: ["a/b", "c/d"],
        skills: ["s1", "s2"],
      }),
    );
  });

  it("omits new enqueue params by default and maps bare --auto-merge to true", async () => {
    const client = mockClient();
    await runDaemonCli(["jobs", "enqueue", "plain", "--json"]);
    const plain = (client.factoryEnqueueJob.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    for (const key of ["baseRef", "baseJobId", "chainWorktree", "worktree", "autoMerge", "model", "thinking", "fallbackModels", "skills"]) {
      expect(plain).not.toHaveProperty(key);
    }
    await runDaemonCli(["jobs", "enqueue", "x", "--auto-merge", "--no-worktree", "--json"]);
    expect(client.factoryEnqueueJob).toHaveBeenLastCalledWith(
      expect.objectContaining({ autoMerge: true, worktree: false }),
    );
  });

  it("forwards autoRebase to worktree merge and job-merge", async () => {
    const client = mockClient();
    await runDaemonCli(["worktree", "merge", "conv-1", "--no-auto-rebase", "--json"]);
    expect(client.mergeConversation).toHaveBeenCalledWith("conv-1", expect.objectContaining({ autoRebase: false }));
    await runDaemonCli(["job-merge", "job-9", "--auto-rebase", "--json"]);
    expect(client.factoryMergeJob).toHaveBeenCalledWith("job-9", expect.objectContaining({ autoRebase: true }));
    await runDaemonCli(["job-merge", "job-9", "--json"]);
    expect((client.factoryMergeJob.mock.calls[1] as unknown[])[1]).not.toHaveProperty("autoRebase");
  });

  it("rejects empty values for the new value flags", async () => {
    await expect(runDaemonCli(["jobs", "enqueue", "x", "--skill", " "])).rejects.toThrow("--skill must be non-empty");
    await expect(runDaemonCli(["jobs", "enqueue", "x", "--base-ref", ""])).rejects.toThrow("--base-ref must be non-empty");
  });
});

describe("Wave 6 daemon CLI events, decisions, and actors enable/disable", () => {
  const captureCli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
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
  };

  const isolatedFlags = (): string[] => {
    const root = makeTempDir("pf-cli-w6-flags-");
    return [
      "--agent-dir",
      path.join(root, "agent"),
      "--runtime-dir",
      path.join(root, "run"),
      "--state-dir",
      path.join(root, "state"),
    ];
  };

  it("documents events, decisions, and actors enable/disable in --help and validates flags/args", async () => {
    const helpRes = await captureCli(["--help"]);
    expect(helpRes.code).toBe(0);
    for (const token of [
      "events",
      "decisions",
      "enable|disable",
      "--topic",
      "--after",
      "--follow",
      "--answer",
      "--note",
      "--reason",
    ]) {
      expect(helpRes.stdout).toContain(token);
    }

    // events validation and stopped-daemon behavior
    const eventsBadPos = await captureCli(["events", "unexpected"]);
    expect(eventsBadPos.code).toBe(2);
    expect(eventsBadPos.stderr).toContain("Usage: pi-fabric daemon events");

    await expect(runDaemonCli(["events", "--after", "-1"])).rejects.toThrow("Invalid --after value");
    await expect(runDaemonCli(["events", "--topic", "  "])).rejects.toThrow("--topic must be non-empty");

    const eventsStopped = await captureCli(["events", "--json", ...isolatedFlags()]);
    expect(eventsStopped.code).toBe(0);
    expect(JSON.parse(eventsStopped.stdout)).toEqual([]);

    const followStopped = await captureCli(["events", "--follow", "--json", ...isolatedFlags()]);
    expect(followStopped.code).toBe(1);
    expect(JSON.parse(followStopped.stdout)).toEqual({ running: false });

    // decisions validation
    const decBadAction = await captureCli(["decisions", "bogus"]);
    expect(decBadAction.code).toBe(2);
    expect(decBadAction.stderr).toContain("expected list|answer|cancel");

    const decListBadPos = await captureCli(["decisions", "list", "extra"]);
    expect(decListBadPos.code).toBe(2);
    expect(decListBadPos.stderr).toContain("Usage: pi-fabric daemon decisions");

    const decAnsMissingId = await captureCli(["decisions", "answer"]);
    expect(decAnsMissingId.code).toBe(2);
    expect(decAnsMissingId.stderr).toContain("Usage: pi-fabric daemon decisions answer");

    const decAnsMissingChoice = await captureCli(["decisions", "answer", "dec-1"]);
    expect(decAnsMissingChoice.code).toBe(2);
    expect(decAnsMissingChoice.stderr).toContain("Usage: pi-fabric daemon decisions answer");

    const decAnsAmbiguous = await captureCli(["decisions", "answer", "dec-1", "extra", "--answer", "yes"]);
    expect(decAnsAmbiguous.code).toBe(2);
    expect(decAnsAmbiguous.stderr).toContain("Usage: pi-fabric daemon decisions answer");

    await expect(runDaemonCli(["decisions", "answer", "dec-1", "--answer", " "])).rejects.toThrow(
      "--answer must be non-empty",
    );

    const decCancelMissing = await captureCli(["decisions", "cancel"]);
    expect(decCancelMissing.code).toBe(2);
    expect(decCancelMissing.stderr).toContain("Usage: pi-fabric daemon decisions cancel");

    const decCancelExtra = await captureCli(["decisions", "cancel", "dec-1", "extra"]);
    expect(decCancelExtra.code).toBe(2);
    expect(decCancelExtra.stderr).toContain("Usage: pi-fabric daemon decisions cancel");

    // actors enable/disable validation
    const actorsUnknown = await captureCli(["actors", "bogus"]);
    expect(actorsUnknown.code).toBe(2);
    expect(actorsUnknown.stderr).toContain("expected get|upsert|delete|enable|disable|ask|tell");

    const enableMissing = await captureCli(["actors", "enable"]);
    expect(enableMissing.code).toBe(2);
    expect(enableMissing.stderr).toContain("Usage: pi-fabric daemon actors enable");

    const disableMissing = await captureCli(["actors", "disable"]);
    expect(disableMissing.code).toBe(2);
    expect(disableMissing.stderr).toContain("Usage: pi-fabric daemon actors disable");

    const enableExtra = await captureCli(["actors", "enable", "a1", "extra"]);
    expect(enableExtra.code).toBe(2);
    expect(enableExtra.stderr).toContain("Usage: pi-fabric daemon actors enable");
  });

  it("supports events --follow (NDJSON + human) with clean SIGINT stop and positional decision answers", async () => {
    const stopMock = vi.fn(async () => {});
    let capturedWatchHandler: ((ev: unknown) => void) | undefined;
    const fakeClient = {
      closed: false,
      factoryEventsWatch: vi.fn(async (_params: unknown, onEvent: (ev: unknown) => void) => {
        capturedWatchHandler = onEvent;
        return { subscriptionId: "sub-1", stop: stopMock };
      }),
      factoryDecisionsAnswer: vi.fn(async (params: { id: string; answer: string; note?: string; cwd?: string }) => ({
        decision: {
          id: params.id,
          title: "Approve?",
          status: "answered",
          cwd: params.cwd,
        },
      })),
      close: vi.fn(),
    };
    vi.spyOn(FabricDaemonClient, "connectExisting").mockResolvedValue(fakeClient as unknown as FabricDaemonClient);

    // 1. Positional answer forwarding
    const repoArg = path.resolve("/tmp/repo-dec");
    const posAns = await captureCli(["decisions", "answer", "dec-42", "approve", "--note", "lgtm", "--cwd", repoArg, "--json"]);
    expect(posAns.code, posAns.stderr).toBe(0);
    expect(fakeClient.factoryDecisionsAnswer).toHaveBeenCalledWith({
      id: "dec-42",
      answer: "approve",
      note: "lgtm",
      cwd: repoArg,
    });
    expect(JSON.parse(posAns.stdout)).toMatchObject({ id: "dec-42", status: "answered" });

    // 2. --follow --json NDJSON stream and SIGINT stop
    let ndjsonOut = "";
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      ndjsonOut += String(chunk);
      return true;
    }) as typeof process.stdout.write);
    try {
      const followPromise = runDaemonCli(["events", "--follow", "--topic", "factory.*", "--after", "2", "--json"]);
      await vi.waitFor(() => expect(capturedWatchHandler).toBeDefined());
      expect(fakeClient.factoryEventsWatch).toHaveBeenCalledWith(
        { topics: ["factory.*"], afterSeq: 2 },
        expect.any(Function),
      );
      capturedWatchHandler!({
        seq: 3,
        id: "ev-3",
        topic: "factory.job.completed",
        source: "engine",
        payload: { jobId: "j-1" },
        createdAt: 1_700_000_000_000,
      });
      process.emit("SIGINT", "SIGINT");
      const code = await followPromise;
      expect(code).toBe(0);
      expect(stopMock).toHaveBeenCalledTimes(1);
      const line = JSON.parse(ndjsonOut.trim());
      expect(line).toMatchObject({ seq: 3, topic: "factory.job.completed", source: "engine" });
    } finally {
      outSpy.mockRestore();
    }
  });

  it("executes events, decisions (list/answer/cancel), and actors enable/disable live against daemon", async () => {
    const root = makeTempDir("pf-cli-w6-live-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir });
    if (!client) throw new Error("Failed to connect to test daemon");
    cleanups.push(() => client.close());

    const pathFlags = ["--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir];

    // 1. actors enable / disable
    const actor = await client.factoryUpsertActor({
      name: "ops-watcher",
      cwd: repoDir,
      definition: { instructions: "Watch ops.", topics: ["factory.*"] },
    });
    expect(actor.enabled).toBe(true);

    const disableRes = await runCliProcess([
      "daemon",
      "actors",
      "disable",
      "ops-watcher",
      "--cwd",
      repoDir,
      "--json",
      ...pathFlags,
    ]);
    expect(disableRes.code, disableRes.stderr).toBe(0);
    expect(JSON.parse(disableRes.stdout)).toMatchObject({ id: actor.id, name: "ops-watcher", enabled: false });

    const enableRes = await runCliProcess([
      "daemon",
      "actors",
      "enable",
      actor.id,
      "--cwd",
      repoDir,
      ...pathFlags,
    ]);
    expect(enableRes.code, enableRes.stderr).toBe(0);
    expect(enableRes.stdout).toContain(`Enabled actor ops-watcher (${actor.id}`);
    expect((await client.factoryGetActor(actor.id, repoDir))?.enabled).toBe(true);

    // 2. decisions list / answer / cancel
    // Initialize server DecisionStore watcher for repoDir, then raise two decisions.
    const emptyList = await runCliProcess(["daemon", "decisions", "--cwd", repoDir, "--json", ...pathFlags]);
    expect(emptyList.code, emptyList.stderr).toBe(0);
    expect(JSON.parse(emptyList.stdout)).toEqual([]);

    const mesh = new MeshStore(path.join(repoDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000);
    const dStore = new DecisionStore(mesh, { id: "agent-1", name: "agent-1", kind: "agent" });
    const d1 = await dStore.raise({
      kind: "question",
      title: "Deploy target?",
      options: [{ id: "staging", label: "Staging" }, { id: "prod", label: "Prod" }],
    });
    const d2 = await dStore.raise({
      kind: "question",
      title: "Keep artifact?",
      input: "text",
    });

    const listDefault = await runCliProcess(["daemon", "decisions", "--cwd", repoDir, "--json", ...pathFlags]);
    expect(listDefault.code, listDefault.stderr).toBe(0);
    const listedIds = (JSON.parse(listDefault.stdout) as Array<{ id: string }>).map((d) => d.id);
    expect(listedIds).toEqual(expect.arrayContaining([d1.id, d2.id]));

    const ansRes = await runCliProcess([
      "daemon",
      "decisions",
      "answer",
      d1.id,
      "--answer",
      "staging",
      "--note",
      "canary ok",
      "--cwd",
      repoDir,
      "--json",
      ...pathFlags,
    ]);
    expect(ansRes.code, ansRes.stderr).toBe(0);
    expect(JSON.parse(ansRes.stdout)).toMatchObject({ id: d1.id, status: "answered" });

    const cancelRes = await runCliProcess([
      "daemon",
      "decisions",
      "cancel",
      d2.id,
      "--reason",
      "superseded",
      "--cwd",
      repoDir,
      "--json",
      ...pathFlags,
    ]);
    expect(cancelRes.code, cancelRes.stderr).toBe(0);
    expect(JSON.parse(cancelRes.stdout)).toMatchObject({ id: d2.id, status: "cancelled" });

    const openAfter = await runCliProcess([
      "daemon",
      "decisions",
      "list",
      "--status",
      "open",
      "--cwd",
      repoDir,
      "--json",
      ...pathFlags,
    ]);
    expect(openAfter.code, openAfter.stderr).toBe(0);
    expect(JSON.parse(openAfter.stdout)).toEqual([]);

    // 3. events list (JSON + human) & --follow SIGINT against real process
    const evListJson = await runCliProcess([
      "daemon",
      "events",
      "--topic",
      "factory.decision.*",
      "--after",
      "0",
      "--limit",
      "20",
      "--json",
      ...pathFlags,
    ]);
    expect(evListJson.code, evListJson.stderr).toBe(0);
    const decisionEvents = JSON.parse(evListJson.stdout) as Array<{ seq: number; topic: string; source: string }>;
    expect(decisionEvents.some((e) => e.topic === "factory.decision.answered")).toBe(true);
    expect(decisionEvents.some((e) => e.topic === "factory.decision.cancelled")).toBe(true);

    const evListHuman = await runCliProcess([
      "daemon",
      "events",
      "--topic",
      "factory.decision.answered",
      "--limit",
      "5",
      ...pathFlags,
    ]);
    expect(evListHuman.code, evListHuman.stderr).toBe(0);
    expect(evListHuman.stdout).toMatch(/#\d+ factory\.decision\.answered source=server/);

    // Real spawned `--follow --after 0 --json` exits 0 cleanly on SIGINT after streaming replayed NDJSON.
    const followChild = spawn(
      process.execPath,
      [distCliEntry, "daemon", "events", "--follow", "--after", "0", "--topic", "factory.decision.*", "--json", ...pathFlags],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    cleanups.push(() => {
      if (followChild.exitCode === null && followChild.signalCode === null) followChild.kill("SIGKILL");
    });
    let followStdout = "";
    let followStderr = "";
    followChild.stdout.on("data", (d: Buffer) => {
      followStdout += d.toString("utf8");
    });
    followChild.stderr.on("data", (d: Buffer) => {
      followStderr += d.toString("utf8");
    });
    const followClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      followChild.on("error", reject);
      followChild.on("close", (code, signal) => resolve({ code, signal }));
    });
    await vi.waitFor(() => expect(followStdout).toContain("factory.decision.answered"), { timeout: 10_000 });
    followChild.kill("SIGINT");
    const { code: followCode, signal: followSignal } = await followClosed;
    expect(followSignal).toBeNull();
    expect(followCode, followStderr).toBe(0);
    const ndjsonLines = followStdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { topic: string });
    expect(ndjsonLines.some((e) => e.topic === "factory.decision.answered")).toBe(true);
  });

  it("defaults daemon decisions list/answer/cancel cwd to process.cwd() when --cwd is omitted", async () => {
    const root = makeTempDir("pf-cli-decisions-cwd-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "cli-test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "CLI Test"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "hi\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "test-cli-decisions-cwd",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
    });
    cleanups.push(() => server.close());

    const mesh = new MeshStore(path.join(repoDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000);
    const dStore = new DecisionStore(mesh, { id: "agent-cwd", name: "agent-cwd", kind: "agent" });
    const d1 = await dStore.raise({
      kind: "question",
      title: "Pick target without --cwd",
      options: [{ id: "alpha", label: "Alpha" }],
    });
    const d2 = await dStore.raise({
      kind: "question",
      title: "Cancel without --cwd",
      input: "text",
    });

    const pathFlags = ["--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir];

    const listRes = await runCliProcess(["daemon", "decisions", "--json", ...pathFlags], { cwd: repoDir });
    expect(listRes.code, listRes.stderr).toBe(0);
    expect((JSON.parse(listRes.stdout) as Array<{ id: string }>).map((d) => d.id)).toEqual(
      expect.arrayContaining([d1.id, d2.id]),
    );

    const ansRes = await runCliProcess(
      ["daemon", "decisions", "answer", d1.id, "--answer", "alpha", "--json", ...pathFlags],
      { cwd: repoDir },
    );
    expect(ansRes.code, ansRes.stderr).toBe(0);
    expect(JSON.parse(ansRes.stdout)).toMatchObject({ id: d1.id, status: "answered" });

    const cancelRes = await runCliProcess(
      ["daemon", "decisions", "cancel", d2.id, "--reason", "not needed", "--json", ...pathFlags],
      { cwd: repoDir },
    );
    expect(cancelRes.code, cancelRes.stderr).toBe(0);
    expect(JSON.parse(cancelRes.stdout)).toMatchObject({ id: d2.id, status: "cancelled" });
  });
});
