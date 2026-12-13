import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { parseFabricCliArgs } from "../src/cli/args.js";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { FabricDaemonServer } from "../src/daemon/server.js";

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
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runCliProcess(
  args: string[],
  options: { stdin?: string; env?: Record<string, string> } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [distCliEntry, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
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
});
