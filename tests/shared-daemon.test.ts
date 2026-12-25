import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { normalizeScope } from "../src/scope.js";
import { encodeWireMessage, NdjsonDecoder, type DaemonPendingApproval } from "../src/daemon/protocol.js";
import { FabricDaemonServer } from "../src/daemon/server.js";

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

function createOfflineModels(handler: (context: { messages: Array<{ role?: string; content?: unknown }> }) => ReturnType<typeof fauxAssistantMessage>) {
  const models = createModels();
  const faux = fauxProvider({
    provider: "offline",
    models: [
      { id: "fast", reasoning: true, input: ["text", "image"] },
      { id: "alt", reasoning: false, input: ["text"] },
    ],
    tokensPerSecond: 100_000,
  });
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 200 }, () => handler));
  return {
    models,
    faux,
    listModels: () => [
      {
        provider: "offline",
        id: "fast",
        name: "Offline Fast",
        key: "offline/fast",
        reasoning: true,
        contextWindow: 128_000,
        maxTokens: 8_192,
        input: ["text", "image"],
      },
      {
        provider: "offline",
        id: "alt",
        name: "Offline Alt",
        key: "offline/alt",
        reasoning: false,
        contextWindow: 64_000,
        maxTokens: 4_096,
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

async function startTestDaemon(
  offline: ReturnType<typeof createOfflineModels>,
  overrides: Partial<Parameters<typeof FabricDaemonServer.start>[0]> = {},
) {
  const root = makeTempDir("pf-daemon-test-");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "run");
  const stateDir = path.join(root, "state");
  const server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash: "testbuild01",
    maxShards: 4,
    shardSoftLimit: 2,
    idleExitMs: 0,
    inProcessShards: true,
    models: offline.models,
    listModels: offline.listModels,
    defaultModel: offline.defaultModel,
    ...overrides,
  });
  cleanups.push(async () => {
    await server.close();
  });
  const client = await FabricDaemonClient.connectExisting({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash: "testbuild01",
  });
  expect(client).toBeDefined();
  cleanups.push(() => client!.close());
  return { root, agentDir, runtimeDir, stateDir, server, client: client! };
}

describe("Shared sharded pi-durable daemon", () => {
  it("authenticates clients, spreads conversations across shards, streams Chord deltas, and survives restart", async () => {
    const offline = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      return fauxAssistantMessage(`echo:${prompt}`);
    });
    const { agentDir, runtimeDir, stateDir, server, client } = await startTestDaemon(offline);
    const workDir = makeTempDir("pf-work-");

    // 1. Reject bad auth token on raw socket.
    const badAuthErr = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(server.paths.socketPath);
      const dec = new NdjsonDecoder();
      sock.on("connect", () => {
        sock.write(encodeWireMessage({ type: "req", id: 1, method: "hello", params: { token: "wrong", protocolVersion: 1 } }));
      });
      sock.on("data", (chunk) => {
        for (const msg of dec.push(chunk)) {
          if (msg.type === "res") {
            sock.destroy();
            resolve(msg.ok ? "ok" : (msg.error?.message ?? "err"));
          }
        }
      });
      sock.on("error", reject);
    });
    expect(badAuthErr).toContain("Invalid daemon authentication token");

    const ownerJson = JSON.parse(fs.readFileSync(server.paths.ownerPath, "utf8")) as { token: string };
    const sameLengthWrong = (ownerJson.token[0] === "0" ? "1" : "0") + ownerJson.token.slice(1);
    const sameLenErr = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(server.paths.socketPath);
      const dec = new NdjsonDecoder();
      sock.on("connect", () => {
        sock.write(encodeWireMessage({ type: "req", id: 1, method: "hello", params: { token: sameLengthWrong, protocolVersion: 1 } }));
      });
      sock.on("data", (chunk) => {
        for (const msg of dec.push(chunk)) {
          if (msg.type === "res") {
            sock.destroy();
            resolve(msg.ok ? "ok" : (msg.error?.message ?? "err"));
          }
        }
      });
      sock.on("error", reject);
    });
    expect(sameLenErr).toContain("Invalid daemon authentication token");

    // 2. Create 5 conversations across shards (shardSoftLimit = 2, maxShards = 4).
    const createdIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const conv = await client.createConversation({
        cwd: workDir,
        name: `agent-${i}`,
        kind: i === 0 ? "session" : "agent",
      });
      createdIds.push(conv.id);
    }

    const status = await client.status();
    expect(status.totalConversations).toBe(5);
    expect(status.shards.length).toBeGreaterThanOrEqual(2);

    // 3. Watch conversation 0 and verify view_init + view_delta + submission_settled.
    let view: ConversationView | undefined;
    let deltaCount = 0;
    const watch = await client.watch(
      { conversationId: createdIds[0]!, window: { min: 20, max: 50 } },
      {
        onSnapshot: (v) => {
          view = v as ConversationView;
        },
        onDelta: (ops) => {
          deltaCount++;
          if (view) view = applyImmutable(view, ops as Op[]);
        },
      },
    );

    await client.submit({ conversationId: createdIds[0]!, content: "hello shared world" });
    const settled = await client.wait(createdIds[0]!, 10_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toBe("echo:hello shared world");
    expect(deltaCount).toBeGreaterThan(0);
    expect(view?.entries.length).toBeGreaterThanOrEqual(2);
    await watch.stop();

    // 4. Fork conversation 0 and verify independent branch.
    const firstEntryId = Number(view!.entries[0]!.id);
    const forked = await client.fork(createdIds[0]!, firstEntryId, undefined, "forked-branch");
    expect(forked.name).toBe("forked-branch");
    await client.submit({ conversationId: forked.id, content: "branch question" });
    const forkSettled = await client.wait(forked.id, 10_000);
    expect(forkSettled.text).toBe("echo:branch question");

    // 5. Prefix lookup + entries paging + bash execution.
    const byPrefix = await client.getConversation(createdIds[0]!.slice(0, 8));
    expect(byPrefix.id).toBe(createdIds[0]);
    const page = await client.entries({ conversationId: createdIds[0]!, limit: 10, order: "ascending" });
    expect(page.items.length).toBeGreaterThanOrEqual(2);
    const bash = await client.execBash({ cwd: workDir, command: "echo daemon-bash-ok" });
    expect(bash.exitCode).toBe(0);
    expect(bash.output).toContain("daemon-bash-ok");

    // 6. Restart daemon on the SAME SQLite stateDir and verify durability!
    client.close();
    await server.close();

    const restarted = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
      maxShards: 4,
      shardSoftLimit: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(async () => {
      await restarted.close();
    });
    const client2 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
    });
    expect(client2).toBeDefined();
    cleanups.push(() => client2!.close());

    const afterRestart = await client2!.listConversations({ limit: 20 });
    expect(afterRestart.conversations.length).toBe(6);
    const entriesAfter = await client2!.entries({ conversationId: createdIds[0]!, limit: 20, order: "ascending" });
    expect(entriesAfter.items.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(entriesAfter.items)).toContain("echo:hello shared world");
  });

  it("enforces writePolicy confinement and durable approval signals", async () => {
    const workDir = makeTempDir("pf-policy-work-");
    const targetFile = path.join(workDir, "note.txt");
    fs.writeFileSync(targetFile, "original", "utf8");

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`tool_done:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("try-write")) {
        return fauxAssistantMessage([fauxToolCall("write", { path: targetFile, content: "mutated" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("ok");
    });

    const { client } = await startTestDaemon(offline);

    // 1. Read-only conversation blocks write tool via writePolicyDenial.
    const readOnlyConv = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      writePolicy: { readOnly: true, writableRoots: [], shell: "deny" },
    });
    await client.submit({ conversationId: readOnlyConv.id, content: "try-write" });
    const roResult = await client.wait(readOnlyConv.id, 10_000);
    expect(roResult.status).toBe("done");
    expect(fs.readFileSync(targetFile, "utf8")).toBe("original");
    expect(roResult.text).toMatch(/read-only|denied|blocked/i);

    // 2. Interactive approvalMode: "ask" parks on DaemonApprovalSignal and wakes on answerApproval.
    const askConv = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      approvalMode: "ask",
    });

    const approvals: DaemonPendingApproval[] = [];
    const watch = await client.watch(
      { conversationId: askConv.id },
      {
        onApprovalRequest: (approval) => {
          approvals.push(approval);
          void client.answerApproval({
            conversationId: approval.conversationId,
            taskId: approval.taskId,
            key: approval.key,
            allow: true,
          });
        },
      },
    );

    await client.submit({ conversationId: askConv.id, content: "try-write" });
    const askResult = await client.wait(askConv.id, 10_000);
    await watch.stop();
    expect(askResult.status).toBe("done");
    expect(approvals.length).toBe(1);
    expect(approvals[0]!.toolName).toBe("write");
    expect(fs.readFileSync(targetFile, "utf8")).toBe("mutated");
  });

  it("runs fabric_exec with pi.read, mesh.put, and recursive agents.run across shards", async () => {
    const workDir = makeTempDir("pf-fabric-exec-");
    const sampleFile = path.join(workDir, "hello.txt");
    fs.writeFileSync(sampleFile, "hello from disk", "utf8");

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`final:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt === "run-fabric-program") {
        const code = [
          `const text = await pi.read({ path: ${JSON.stringify(sampleFile)} });`,
          `await mesh.put({ key: "daemon/check", value: { ok: true, saw: String(text).trim() } });`,
          `const child = await agents.run({ name: "helper", task: "child-ping" });`,
          `return { file: String(text).trim(), childText: child.text };`,
        ].join("\n");
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      if (prompt === "child-ping") {
        return fauxAssistantMessage("child-pong");
      }
      return fauxAssistantMessage(`other:${prompt}`);
    });

    const { client } = await startTestDaemon(offline);
    const parent = await client.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });

    await client.submit({ conversationId: parent.id, content: "run-fabric-program" });
    const settled = await client.wait(parent.id, 15_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("hello from disk");
    expect(settled.text).toContain("child-pong");

    // Verify child conversation was registered in the daemon index.
    const { conversations } = await client.listConversations({ parentId: parent.id });
    expect(conversations.length).toBe(1);
    expect(conversations[0]!.name).toBe("helper");
  });

  it("routes non-pi-durable runner requests through AgentManager and honors agents.launchWrapper", async () => {
    const workDir = makeTempDir("pf-daemon-ext-work-");
    const root = makeTempDir("pf-daemon-ext-root-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });

    const wrapperMarker = path.join(root, "wrapper-env.json");
    const fakeWrapper = path.join(root, "fake-wrapper.mjs");
    fs.writeFileSync(
      fakeWrapper,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        `fs.writeFileSync(${JSON.stringify(wrapperMarker)}, JSON.stringify({ cwd: process.env.PI_FABRIC_LAUNCH_CWD, runId: process.env.PI_FABRIC_LAUNCH_RUN_ID }));`,
        "const [cmd, ...args] = process.argv.slice(2);",
        "const res = spawnSync(cmd, args, { stdio: 'inherit' });",
        "process.exit(res.status ?? 1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const fakeClaude = path.join(root, "fake-claude.mjs");
    fs.writeFileSync(
      fakeClaude,
      [
        "#!/usr/bin/env node",
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.once('line', () => {",
        "  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1', model: 'claude-sonnet-4-6' }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'external-claude-ok' }], usage: { input_tokens: 5, output_tokens: 3 } } }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'external-claude-ok', total_cost_usd: 0.001, num_turns: 1, usage: { input_tokens: 5, output_tokens: 3 } }) + '\\n');",
        "  rl.close();",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({
        agents: {
          notifyOnComplete: false,
          launchWrapper: [process.execPath, fakeWrapper],
          claude: { binary: fakeClaude, model: "claude/claude-sonnet-4-6" },
        },
      }),
      "utf8",
    );

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`final:${lastMessageText(ctx.messages)}`);
      }
      const code = [
        `const child = await agents.run({ name: "ext-claude", runner: "claude", tools: ["read"], task: "hello" });`,
        `await agents.spawn({ name: "unattended", runner: "claude", tools: ["read"], task: "hello" });`,
        `const listed = await agents.list();`,
        `return { status: child.status, text: child.text, listedCount: listed.length };`,
      ].join("\n");
      return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testext01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testext01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const parent = await client!.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });
    await client!.submit({ conversationId: parent.id, content: "run-external-child" });
    const settled = await client!.wait(parent.id, 20_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("external-claude-ok");
    expect(settled.text).toContain("completed");
    await vi.waitFor(async () => {
      expect(await server.status()).toMatchObject({ totalConversations: 3, activeConversations: 0 });
    }, { timeout: 10_000 });
    expect(fs.existsSync(wrapperMarker)).toBe(true);
    const seen = JSON.parse(fs.readFileSync(wrapperMarker, "utf8")) as { cwd?: string; runId?: string };
    expect(seen.cwd).toBe(fs.realpathSync(workDir));
    expect(typeof seen.runId).toBe("string");
  });

  it("preserves write confinement and coding-pipeline overrides when routing external children through AgentManager", async () => {
    const workDir = makeTempDir("pf-daemon-ext-policy-work-");
    const root = makeTempDir("pf-daemon-ext-policy-root-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });

    const marker = path.join(root, "policy-marker.json");
    const verifyMarker = path.join(root, "verify-ran.txt");
    const fakePi = path.join(root, "fake-pi-ok.mjs");
    fs.writeFileSync(
      fakePi,
      [
        "#!/usr/bin/env node",
        "import readline from 'node:readline';",
        "const send = (e) => process.stdout.write(JSON.stringify(e) + '\\n');",
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const cmd = JSON.parse(line);",
        "  if (cmd.type === 'prompt') {",
        "    send({ type: 'response', command: 'prompt', success: true });",
        "    send({ type: 'agent_start' });",
        "    send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'confined-ok' }] } });",
        "    setTimeout(() => send({ type: 'agent_settled' }), 10);",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const fakeWrapper = path.join(root, "policy-wrapper.mjs");
    fs.writeFileSync(
      fakeWrapper,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        "const [cmd, ...args] = process.argv.slice(2);",
        "const wpIdx = args.indexOf('--write-policy');",
        "const writePolicy = wpIdx >= 0 ? JSON.parse(args[wpIdx + 1]) : null;",
        `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ writePolicy }));`,
        "const res = spawnSync(cmd, args, { stdio: 'inherit' });",
        "process.exit(res.status ?? 1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const savedPi = process.env.PI_FABRIC_PI_BINARY;
    process.env.PI_FABRIC_PI_BINARY = fakePi;
    cleanups.push(() => {
      if (savedPi === undefined) delete process.env.PI_FABRIC_PI_BINARY;
      else process.env.PI_FABRIC_PI_BINARY = savedPi;
    });

    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({
        agents: {
          notifyOnComplete: false,
          launchWrapper: [process.execPath, fakeWrapper],
          codingPipeline: {
            defaultVerifyCommand: `node -e "require('node:fs').writeFileSync(${JSON.stringify(verifyMarker)}, 'ran')"`,
            defaultAutoCommit: true,
          },
        },
      }),
      "utf8",
    );

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`done:${lastMessageText(ctx.messages)}`);
      }
      const code = [
        "const r = await agents.run({",
        "  name: 'confined-ext',",
        "  runner: 'pi',",
        "  readOnly: true,",
        "  verify: false,",
        "  autoCommit: false,",
        "  autoMerge: false,",
        "  task: 'NO_QUESTION',",
        "});",
        "return { status: r.status, text: r.text };",
      ].join("\n");
      return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testextpol01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testextpol01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const parent = await client!.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });
    await client!.submit({ conversationId: parent.id, content: "run-confined-external" });
    const settled = await client!.wait(parent.id, 25_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("confined-ok");
    expect(fs.existsSync(marker)).toBe(true);
    const seen = JSON.parse(fs.readFileSync(marker, "utf8")) as { writePolicy: { readOnly?: boolean; shell?: string } | null };
    expect(seen.writePolicy).toMatchObject({ readOnly: true, shell: "deny" });
    // Explicit verify: false must NOT fall back to agents.codingPipeline.defaultVerifyCommand.
    expect(fs.existsSync(verifyMarker)).toBe(false);
  }, 30_000);

  it("forwards scope narrowing, skills selection, maxTurns, appendSystemPrompt, and parent-delete cleanup on external Pi launches", async () => {
    const workDir = makeTempDir("pf-daemon-ext-scope-work-");
    const root = makeTempDir("pf-daemon-ext-scope-root-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });

    const marker = path.join(root, "launch-args.json");
    const fakePi = path.join(root, "fake-pi-ok.mjs");
    fs.writeFileSync(
      fakePi,
      [
        "#!/usr/bin/env node",
        "import readline from 'node:readline';",
        "const send = (e) => process.stdout.write(JSON.stringify(e) + '\\n');",
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const cmd = JSON.parse(line);",
        "  if (cmd.type === 'prompt') {",
        "    send({ type: 'response', command: 'prompt', success: true });",
        "    send({ type: 'agent_start' });",
        "    const payload = JSON.stringify({",
        "      ok: 'scoped-ext-ok',",
        "      budget: process.env.PI_FABRIC_BUDGET ?? null,",
        "      budgetFile: process.env.PI_FABRIC_BUDGET_FILE ?? null,",
        "    });",
        "    send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: payload }] } });",
        "    setTimeout(() => send({ type: 'agent_settled' }), 10);",
        "  }",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    const fakeWrapper = path.join(root, "args-wrapper.mjs");
    fs.writeFileSync(
      fakeWrapper,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        "const [cmd, ...args] = process.argv.slice(2);",
        "const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };",
        "const scope = flag('--scope') ? JSON.parse(flag('--scope')) : null;",
        "const skills = flag('--skills') ? JSON.parse(flag('--skills')) : null;",
        "const maxTurns = flag('--max-turns') ? Number(flag('--max-turns')) : null;",
        "const systemPrompt = flag('--system-prompt');",
        `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ scope, skills, maxTurns, systemPrompt }));`,
        "const res = spawnSync(cmd, args, { stdio: 'inherit' });",
        "process.exit(res.status ?? 1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const savedPi = process.env.PI_FABRIC_PI_BINARY;
    process.env.PI_FABRIC_PI_BINARY = fakePi;
    cleanups.push(() => {
      if (savedPi === undefined) delete process.env.PI_FABRIC_PI_BINARY;
      else process.env.PI_FABRIC_PI_BINARY = savedPi;
    });

    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({
        agents: {
          notifyOnComplete: false,
          budgetUsd: 5,
          maxTurnsPerChild: 10,
          launchWrapper: [process.execPath, fakeWrapper],
        },
      }),
      "utf8",
    );

    const parentScope = normalizeScope({
      principal: { id: "user:alice" },
      grants: [
        { resource: "mesh:proj/**", actions: ["read", "write"] },
        { resource: "state:proj/**", actions: ["read"] },
      ],
    });

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`done:${lastMessageText(ctx.messages)}`);
      }
      const promptText = lastMessageText(ctx.messages);
      if (promptText.includes("sibling-unscoped")) {
        const code = [
          "let narrowErr = null;",
          "try {",
          "  await agents.run({ name: 'bad-narrow', runner: 'pi', scope: { grants: [{ resource: 'mesh:proj/**', actions: ['read'] }] }, task: 'NO_QUESTION' });",
          "} catch (err) {",
          "  narrowErr = err instanceof Error ? err.message : String(err);",
          "}",
          "const r = await agents.run({ name: 'sibling-ext', runner: 'pi', task: 'NO_QUESTION' });",
          "return { status: r.status, text: r.text, narrowErr };",
        ].join("\n");
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      const code = [
        "let widenError = null;",
        "try {",
        "  await agents.run({",
        "    name: 'widened-ext',",
        "    runner: 'pi',",
        "    scope: { grants: [{ resource: 'mesh:other/**', actions: ['read'] }] },",
        "    task: 'NO_QUESTION',",
        "  });",
        "} catch (err) {",
        "  widenError = err instanceof Error ? err.message : String(err);",
        "}",
        "let invalidResourceError = null;",
        "try {",
        "  await agents.run({",
        "    name: 'invalid-res-ext',",
        "    runner: 'pi',",
        "    scope: { grants: [{ resource: 'not-a-valid-resource', actions: ['read'] }] },",
        "    task: 'NO_QUESTION',",
        "  });",
        "} catch (err) {",
        "  invalidResourceError = err instanceof Error ? err.message : String(err);",
        "}",
        "const r = await agents.run({",
        "  name: 'narrow-ext',",
        "  runner: 'pi',",
        "  skills: false,",
        "  maxTurns: 2,",
        "  systemPrompt: 'base-prompt',",
        "  appendSystemPrompt: 'extra-guidance',",
        "  scope: { grants: [{ resource: 'mesh:proj/sub/*', actions: ['read'] }] },",
        "  task: 'NO_QUESTION',",
        "});",
        "const listed = await agents.list();",
        "return { status: r.status, text: r.text, widenError, invalidResourceError, listedCount: listed.length };",
      ].join("\n");
      return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testextscope01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testextscope01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const parent = await client!.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
      scope: parentScope,
    });
    const sibling = await client!.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });
    const prevBudgetEnv = process.env.PI_FABRIC_BUDGET_FILE;
    // Launch BOTH Parent A and Sibling B while both are alive (concurrent private budget ledgers).
    await client!.submit({ conversationId: parent.id, content: "run-scoped-external" });
    const settled = await client!.wait(parent.id, 25_000);
    expect(settled.status).toBe("done");
    const parsed = JSON.parse((settled.text ?? "").replace(/^done:/, "")) as {
      status: string;
      text: string;
      widenError: string | null;
      invalidResourceError: string | null;
      listedCount: number;
    };
    expect(parsed.status).toBe("completed");
    const childAEnv = JSON.parse(parsed.text) as { ok: string; budget: string | null; budgetFile: string | null };
    expect(childAEnv.ok).toBe("scoped-ext-ok");
    expect(childAEnv.budget).toBe("5");
    expect(typeof childAEnv.budgetFile).toBe("string");
    expect(fs.existsSync(childAEnv.budgetFile!)).toBe(true);
    expect(parsed.widenError).toContain("not covered by the parent scope");
    expect(parsed.invalidResourceError).toContain("Invalid scope resource");
    expect(parsed.listedCount).toBe(1);
    // Daemon external managers must isolate their budget ledgers and never pollute process.env.
    expect(process.env.PI_FABRIC_BUDGET_FILE).toBe(prevBudgetEnv);
    expect(fs.existsSync(marker)).toBe(true);
    const seen = JSON.parse(fs.readFileSync(marker, "utf8")) as {
      scope: { principal?: { id?: string }; grants?: Array<{ resource: string; actions: string[] }> } | null;
      skills: string[] | null;
      maxTurns: number | null;
      systemPrompt: string | null;
    };
    expect(seen.scope?.principal?.id).toBe("user:alice");
    expect(seen.scope?.grants).toEqual([{ resource: "mesh:proj/sub/*", actions: ["read"] }]);
    expect(seen.skills).toEqual([]);
    expect(seen.maxTurns).toBe(2);
    expect(seen.systemPrompt).toContain("base-prompt");
    expect(seen.systemPrompt).toContain("extra-guidance");

    // Launch Sibling B BEFORE deleting Parent A so both managers own concurrent live ledgers.
    await client!.submit({ conversationId: sibling.id, content: "sibling-unscoped" });
    const sibSettled1 = await client!.wait(sibling.id, 25_000);
    expect(sibSettled1.status).toBe("done");
    const sibParsed1 = JSON.parse((sibSettled1.text ?? "").replace(/^done:/, "")) as {
      status: string;
      text: string;
      narrowErr: string | null;
    };
    expect(sibParsed1.status).toBe("completed");
    expect(sibParsed1.narrowErr).toContain("scope narrowing requires a scoped parent session");
    const childBEnv1 = JSON.parse(sibParsed1.text) as { ok: string; budget: string | null; budgetFile: string | null };
    expect(childBEnv1.ok).toBe("scoped-ext-ok");
    expect(childBEnv1.budget).toBe("5");
    expect(typeof childBEnv1.budgetFile).toBe("string");
    expect(childBEnv1.budgetFile).not.toBe(childAEnv.budgetFile);
    expect(fs.existsSync(childAEnv.budgetFile!)).toBe(true);
    expect(fs.existsSync(childBEnv1.budgetFile!)).toBe(true);
    expect(process.env.PI_FABRIC_BUDGET_FILE).toBe(prevBudgetEnv);

    // Deleting Parent A removes A's private ledger while leaving Sibling B's live ledger intact.
    const deleted = await client!.deleteConversation(parent.id);
    expect(deleted.deleted).toBe(true);
    expect(fs.existsSync(childAEnv.budgetFile!)).toBe(false);
    expect(fs.existsSync(childBEnv1.budgetFile!)).toBe(true);
    expect(process.env.PI_FABRIC_BUDGET_FILE).toBe(prevBudgetEnv);

    // Sibling B continues launching against its own surviving ledger after Parent A's deletion.
    await client!.submit({ conversationId: sibling.id, content: "sibling-unscoped" });
    const sibSettled2 = await client!.wait(sibling.id, 25_000);
    expect(sibSettled2.status).toBe("done");
    const sibParsed2 = JSON.parse((sibSettled2.text ?? "").replace(/^done:/, "")) as {
      status: string;
      text: string;
    };
    expect(sibParsed2.status).toBe("completed");
    const childBEnv2 = JSON.parse(sibParsed2.text) as { budgetFile: string | null };
    expect(childBEnv2.budgetFile).toBe(childBEnv1.budgetFile);

    const deletedSib = await client!.deleteConversation(sibling.id);
    expect(deletedSib.deleted).toBe(true);
    expect(fs.existsSync(childBEnv1.budgetFile!)).toBe(false);
    const postStatus = await server.status();
    expect(postStatus.activeConversations).toBe(0);
    expect(postStatus.totalConversations).toBe(0);
  }, 30_000);

  it.skipIf(process.platform === "win32")("preserves the live daemon socket when a racing start fails (#505)", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    const { agentDir, runtimeDir, stateDir, server } = await startTestDaemon(offline);

    // Even if owner.json is missing (the race window between listen() and owner
    // write), a second server start must refuse without unlinking the live socket.
    fs.rmSync(server.paths.ownerPath, { force: true });
    await expect(FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    })).rejects.toThrow(/already running|EADDRINUSE/i);

    expect(fs.existsSync(server.paths.socketPath)).toBe(true);
    // A fresh connection still reaches the surviving daemon.
    const reached = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection(server.paths.socketPath);
      sock.once("connect", () => { sock.destroy(); resolve(true); });
      sock.once("error", () => { sock.destroy(); resolve(false); });
    });
    expect(reached).toBe(true);
  });

  it.skipIf(process.platform === "win32" || !fs.existsSync(path.resolve("dist/daemon.js")))("serializes concurrent daemon cold starts onto one daemon without orphaning d.sock (#505)", async () => {
    const { FabricDaemonClient: DistDaemonClient } = await import(
      pathToFileURL(path.resolve("dist/daemon.js")).href
    ) as typeof import("../src/daemon.js");
    const root = makeTempDir("pf-daemon-cold-race-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const buildHash = "coldrace01";
    const opts = {
      agentDir,
      runtimeDir,
      stateDir,
      buildHash,
      maxShards: 1,
      idleExitMs: 0,
      startupTimeoutMs: 25_000,
    };

    const clients = await Promise.all(
      Array.from({ length: 6 }, () => DistDaemonClient.ensureConnected(opts)),
    );
    cleanups.push(async () => {
      await clients[0]!.shutdown().catch(() => undefined);
      for (const client of clients) client.close();
    });

    const statuses = await Promise.all(clients.map((client) => client.status()));
    const pids = new Set(statuses.map((status) => status.pid));
    expect(pids.size).toBe(1);

    const socketPath = path.join(runtimeDir, "d.sock");
    expect(fs.existsSync(socketPath)).toBe(true);
    const logPath = path.join(runtimeDir, "daemon.log");
    const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    expect(logText).not.toContain("EADDRINUSE");

    const lateClient = await DistDaemonClient.connectExisting(opts);
    expect(lateClient).toBeDefined();
    expect((await lateClient!.status()).pid).toBe([...pids][0]);
    lateClient!.close();
  }, 30_000);

  it("distributes parallel createConversation bursts evenly across all shards without stampeding", async () => {
    const { MemoryStorage } = await import("@earendil-works/pi-durable");
    const offline = createOfflineModels((ctx) => fauxAssistantMessage(`ok:${lastMessageText(ctx.messages)}`));
    const { client } = await startTestDaemon(offline, {
      maxShards: 4,
      shardSoftLimit: 2,
      storageFactory: async (shardId) => {
        if (shardId > 0) await new Promise((resolve) => setTimeout(resolve, 40));
        return new MemoryStorage();
      },
    });
    const workDir = makeTempDir("pf-burst-");

    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        client.createConversation({
          cwd: workDir,
          name: `burst-${i}`,
          kind: "agent",
        }),
      ),
    );

    const perShard = new Map<number, number>();
    for (const conv of created) {
      perShard.set(conv.shardId, (perShard.get(conv.shardId) ?? 0) + 1);
    }
    expect(perShard.get(0)).toBe(2);
    expect(perShard.get(1)).toBe(2);
    expect(perShard.get(2)).toBe(2);
    expect(perShard.get(3)).toBe(2);
  });

  it("ignores completed one-shot agent history when balancing new conversations across shards", async () => {
    const offline = createOfflineModels((ctx) => fauxAssistantMessage(`done:${lastMessageText(ctx.messages)}`));
    const { server, client } = await startTestDaemon(offline, {
      maxShards: 2,
      shardSoftLimit: 2,
    });
    const workDir = makeTempDir("pf-live-count-");

    for (let i = 0; i < 4; i++) {
      const conv = await client.createConversation({
        cwd: workDir,
        name: `finished-${i}`,
        kind: "agent",
      });
      await client.submit({ conversationId: conv.id, content: `task-${i}` });
      const settled = await server.waitForSettlement(conv.id, 10_000);
      expect(settled.status).toBe("done");
    }

    const freshA = await client.createConversation({ cwd: workDir, name: "fresh-a", kind: "agent" });
    const freshB = await client.createConversation({ cwd: workDir, name: "fresh-b", kind: "agent" });
    expect(freshA.shardId).toBe(0);
    expect(freshB.shardId).toBe(0);
  });

  it.skipIf(process.platform === "win32" || !fs.existsSync(path.resolve("dist/daemon.js")))("distributes parallel bursts across real forked remote shards and recovers if a shard crashes", async () => {
    const { FabricDaemonServer: DistDaemonServer, FabricDaemonClient: DistDaemonClient } = await import(
      pathToFileURL(path.resolve("dist/daemon.js")).href
    ) as typeof import("../src/daemon.js");
    const root = makeTempDir("pf-remote-shard-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = makeTempDir("pf-remote-work-");

    const server = await DistDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "remotetest01",
      maxShards: 3,
      shardSoftLimit: 1,
      idleExitMs: 0,
    });
    cleanups.push(async () => {
      await server.close();
    });

    const client = await DistDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "remotetest01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const created = await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        client!.createConversation({ cwd: workDir, name: `remote-${i}`, kind: "agent" }),
      ),
    );
    expect(created.map((c) => c.shardId).sort((a, b) => a - b)).toEqual([0, 1, 2]);

    const beforeStatus = await client!.status();
    const shard1 = beforeStatus.shards.find((s) => s.shardId === 1);
    expect(shard1).toBeDefined();
    expect(shard1!.inProcess).toBe(false);
    const oldPid = shard1!.pid;

    process.kill(oldPid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 250));

    const respawned = await client!.createConversation({
      cwd: workDir,
      name: "after-crash",
      kind: "agent",
      shardId: 1,
    });
    expect(respawned.shardId).toBe(1);
    const afterStatus = await client!.status();
    const newShard1 = afterStatus.shards.find((s) => s.shardId === 1);
    expect(newShard1).toBeDefined();
    expect(newShard1!.pid).not.toBe(oldPid);
  }, 30_000);

  it.skipIf(process.platform === "win32" || !fs.existsSync(path.resolve("dist/daemon.js")))("keeps shards multi-process when serializable extension flags are set and fails active runs immediately on shard crash", async () => {
    const http = await import("node:http");
    const { FabricDaemonServer: DistDaemonServer, FabricDaemonClient: DistDaemonClient } = await import(
      pathToFileURL(path.resolve("dist/daemon.js")).href
    ) as typeof import("../src/daemon.js");

    let activeReqs = 0;
    const sockets = new Set<any>();
    const mockServer = http.createServer((_req, res) => {
      activeReqs += 1;
      sockets.add(res);
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockServer.address() as net.AddressInfo).port;
    cleanups.push(() => {
      for (const s of sockets) s.destroy();
      mockServer.close();
    });

    const root = makeTempDir("pf-crash-active-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = makeTempDir("pf-crash-active-work-");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
      providers: {
        "mock-hang": {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "hang-1", name: "Hang 1", reasoning: false, input: ["text"], contextWindow: 32000, maxTokens: 1024 }],
        },
      },
    }));

    const server = await DistDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "crashactive01",
      maxShards: 2,
      shardSoftLimit: 1,
      idleExitMs: 0,
      inProcessShards: false,
      bridgePiExtensions: true,
      loadPiExtensions: false,
    });
    cleanups.push(() => server.close());

    const client = await DistDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "crashactive01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const c0 = await client!.createConversation({ cwd: workDir, name: "s0", kind: "agent", model: "mock-hang/hang-1" });
    const c1 = await client!.createConversation({ cwd: workDir, name: "s1", kind: "agent", model: "mock-hang/hang-1" });
    expect(c0.shardId).toBe(0);
    expect(c1.shardId).toBe(1);

    await client!.submit({ conversationId: c1.id, content: "hang mid-turn" });
    const deadline = Date.now() + 8_000;
    while (activeReqs === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(activeReqs).toBe(1);

    const midStatus = await client!.status();
    const shard1 = midStatus.shards.find((s) => s.shardId === 1);
    expect(shard1).toBeDefined();
    expect(shard1!.inProcess).toBe(false);
    expect(shard1!.pid).not.toBe(process.pid);

    const settlePromise = server.waitForSettlement(c1.id, 5_000);
    process.kill(shard1!.pid, "SIGKILL");

    const settled = await settlePromise;
    expect(settled.status).toBe("unanswered");
    expect(settled.reason).toBe("shard_exited");
    expect(settled.error).toContain("SIGKILL");

    const listed = await client!.listConversations({});
    const row = listed.conversations.find((c) => c.id === c1.id);
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toContain("SIGKILL");
  }, 30_000);

  it("surfaces provider error detail on unanswered model_error submissions", async () => {
    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "boom", reasoning: false, input: ["text"] }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses([() => { throw new Error("404 model boom_missing not found"); }]);

    const { server, client } = await startTestDaemon(
      {
        models,
        listModels: () => [{ provider: "offline", id: "boom", name: "boom", reasoning: false, contextWindow: 128000, maxTokens: 4096, input: ["text"] }],
        defaultModel: () => ({ provider: "offline", modelId: "boom" }),
      } as any,
      { maxShards: 1 },
    );
    const workDir = makeTempDir("pf-err-detail-");
    const conv = await client.createConversation({ cwd: workDir, name: "err-detail", kind: "agent", model: "offline/boom" });
    await client.submit({ conversationId: conv.id, content: "trigger provider error" });
    const settled = await server.waitForSettlement(conv.id, 15_000);
    expect(settled.status).toBe("unanswered");
    expect(settled.error).toContain("404 model boom_missing not found");
  }, 20_000);

  it("deduplicates concurrent createConversation calls sharing an explicit id onto one shard", async () => {
    const { MemoryStorage } = await import("@earendil-works/pi-durable");
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    const { client } = await startTestDaemon(offline, {
      maxShards: 4,
      shardSoftLimit: 1,
      storageFactory: async (shardId) => {
        if (shardId > 0) await new Promise((resolve) => setTimeout(resolve, 25));
        return new MemoryStorage();
      },
    });
    const workDir = makeTempDir("pf-id-race-");
    const sharedId = "dedup-explicit-id-race";

    const created = await Promise.all(
      Array.from({ length: 16 }, () =>
        client.createConversation({
          id: sharedId,
          cwd: workDir,
          name: "dedup-test",
          kind: "agent",
        }),
      ),
    );

    const uniqueShards = new Set(created.map((c) => c.shardId));
    expect(uniqueShards.size).toBe(1);
    expect(new Set(created.map((c) => c.id)).size).toBe(1);
    const status = await client.status();
    const totalAcrossShards = status.shards.reduce((sum, s) => sum + s.totalConversations, 0);
    expect(totalAcrossShards).toBe(1);
  });

  it("rejects oversized NDJSON frames both newline-terminated and trailing fragments", async () => {
    const { NdjsonDecoder } = await import("../src/daemon/protocol.js");
    const decoder = new NdjsonDecoder(64);
    const hugeValidJson = `${JSON.stringify({ type: "req", id: 1, method: "ping", pad: "x".repeat(200) })}\n`;
    expect(() => decoder.push(hugeValidJson)).toThrow(/exceeded 64 bytes/i);

    const decoder2 = new NdjsonDecoder(64);
    const validPlusHugeTail = `${JSON.stringify({ type: "res", id: 1, ok: true })}\n${"x".repeat(80)}`;
    expect(() => decoder2.push(validPlusHugeTail)).toThrow(/exceeded 64 bytes/i);
  });

  it("preserves completed status for one-shot agents on getConversation and after cold restart", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("finished"));
    const root = makeTempDir("pf-agent-completed-");
    const workDir = makeTempDir("pf-agent-completed-work-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");

    const server1 = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "completed01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server1.close());
    const client1 = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash: "completed01" });
    cleanups.push(() => client1?.close());
    const conv = await client1!.createConversation({ cwd: workDir, name: "oneshot", kind: "agent" });
    await client1!.submit({ conversationId: conv.id, content: "run once" });
    const settled = await server1.waitForSettlement(conv.id, 10_000);
    expect(settled.status).toBe("done");
    expect((await client1!.getConversation(conv.id)).status).toBe("completed");
    client1!.close();
    await server1.close();

    const server2 = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "completed01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server2.close());
    const client2 = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash: "completed01" });
    cleanups.push(() => client2!.close());

    const afterRestart = await client2!.getConversation(conv.id);
    expect(afterRestart.status).toBe("completed");

    const coldSettled = await server2.waitForSettlement(conv.id, 2_000);
    expect(coldSettled.status).toBe("done");
  });

  it("escapes LIKE wildcards in DaemonIndexDb prefix lookup", async () => {
    const { DaemonIndexDb } = await import("../src/daemon/index-db.js");
    const dbDir = makeTempDir("pf-index-like-");
    const db = await DaemonIndexDb.open(path.join(dbDir, "index.sqlite"));
    cleanups.push(() => db.close());

    const now = Date.now();
    db.upsert({
      id: "alpha-1234",
      shardId: 0,
      durableId: "1",
      kind: "agent",
      name: "alpha",
      cwd: dbDir,
      status: "completed",
      fullCodeMode: true,
      turns: 1,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      createdAt: now,
      updatedAt: now,
    });

    expect(db.resolve("%")).toBeUndefined();
    expect(db.resolve("alpha_1234")).toBeUndefined();
    expect(db.resolve("alpha-12")?.id).toBe("alpha-1234");
  });

  it.skipIf(process.platform === "win32" || !fs.existsSync(path.resolve("dist/daemon.js")))("cancels pending approvals and UI prompts immediately when a forked shard crashes", async () => {
    const http = await import("node:http");
    const { FabricDaemonServer: DistDaemonServer, FabricDaemonClient: DistDaemonClient } = await import(
      pathToFileURL(path.resolve("dist/daemon.js")).href
    ) as typeof import("../src/daemon.js");

    const workDir = makeTempDir("pf-crash-pending-work-");
    const targetFile = path.join(workDir, "note.txt");
    const sockets = new Set<import("node:net").Socket>();
    const mockServer = http.createServer((req, res) => {
      req.resume();
      sockets.add(req.socket);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: unknown, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 0,
          model: "tool-1",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      res.write(chunk({ role: "assistant" }, null));
      res.write(chunk({
        tool_calls: [{
          index: 0,
          id: "call_1",
          type: "function",
          function: { name: "write", arguments: JSON.stringify({ path: targetFile, content: "mutated" }) },
        }],
      }, null));
      res.write(chunk({}, "tool_calls"));
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockServer.address() as net.AddressInfo).port;
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      mockServer.close();
    });

    const root = makeTempDir("pf-crash-pending-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
      providers: {
        "mock-tool": {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "tool-1", name: "Tool 1", reasoning: false, input: ["text"], contextWindow: 32000, maxTokens: 1024 }],
        },
      },
    }));
    const extensionFile = path.join(root, "ask-ext.mjs");
    fs.writeFileSync(
      extensionFile,
      `export default function (pi) {
  pi.registerCommand("ask-hang", {
    description: "Block on a UI prompt",
    handler: async (_args, ctx) => {
      await ctx.ui.input("Waiting for the TUI");
    },
  });
}
`,
    );

    const server = await DistDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "crashpend01",
      maxShards: 2,
      shardSoftLimit: 1,
      idleExitMs: 0,
      inProcessShards: false,
      bridgePiExtensions: true,
      loadPiExtensions: false,
      piExtensionPaths: [extensionFile],
    });
    cleanups.push(() => server.close());

    const client = await DistDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash: "crashpend01" });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    await client!.createConversation({ cwd: workDir, name: "s0", kind: "agent" });
    const approvalConv = await client!.createConversation({
      cwd: workDir,
      name: "approval",
      kind: "agent",
      fullCodeMode: false,
      approvalMode: "ask",
      model: "mock-tool/tool-1",
      shardId: 1,
    });
    expect(approvalConv.shardId).toBe(1);

    let approvalParked!: () => void;
    const approvalSeen = new Promise<void>((resolve) => {
      approvalParked = resolve;
    });
    const approvalWatch = await client!.watch(
      { conversationId: approvalConv.id },
      { onApprovalRequest: () => approvalParked() },
    );
    cleanups.push(() => approvalWatch.stop().catch(() => undefined));

    let promptRequestId: string | undefined;
    let promptDelivered!: () => void;
    const promptSeen = new Promise<void>((resolve) => {
      promptDelivered = resolve;
    });
    let promptCancelledAt: number | undefined;
    const promptWatch = await client!.watch(
      { conversationId: approvalConv.id, interactiveUi: true },
      {
        onUiPromptRequest: (prompt) => {
          promptRequestId = prompt.requestId;
          promptDelivered();
        },
        onUiPromptCancelled: (requestId) => {
          if (requestId === promptRequestId) promptCancelledAt = Date.now();
        },
      },
    );
    cleanups.push(() => promptWatch.stop().catch(() => undefined));

    await client!.submit({ conversationId: approvalConv.id, content: "write the note" });
    const hangingCommand = client!.runCommand({ conversationId: approvalConv.id, name: "ask-hang" }).catch(() => undefined);
    await Promise.all([approvalSeen, promptSeen]);

    const status = await client!.status();
    const shard1 = status.shards.find((s) => s.shardId === 1);
    expect(shard1?.inProcess).toBe(false);

    const waiter = server.waitForSettlement(approvalConv.id, 5_000);
    const killedAt = Date.now();
    process.kill(shard1!.pid, "SIGKILL");

    const settled = await waiter;
    expect(settled.status).toBe("unanswered");
    expect(settled.reason).toBe("shard_exited");
    expect(Date.now() - killedAt).toBeLessThan(4_000);
    await hangingCommand;

    const cancelDeadline = Date.now() + 2_000;
    while (promptCancelledAt === undefined && Date.now() < cancelDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(promptCancelledAt).toBeDefined();
    expect(promptCancelledAt! - killedAt).toBeLessThan(4_000);

    expect(fs.existsSync(targetFile)).toBe(false);
  }, 40_000);

  it("refreshes recently watched UI state in the bounded cache (LRU, not FIFO)", async () => {
    const MAX_CACHED_UI_STATES = 512;
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    const { client } = await startTestDaemon(offline, {
      maxShards: 1,
      piExtensionFactories: [{
        name: "ui-status",
        factory: (pi: any) => {
          pi.registerCommand("mark", {
            description: "Set a status line",
            handler: async (_args: string, ctx: any) => {
              ctx.ui.setStatus("mark", "set");
            },
          });
        },
      }],
    } as Partial<Parameters<typeof FabricDaemonServer.start>[0]>);
    const workDir = makeTempDir("pf-ui-lru-work-");

    const mark = async (): Promise<string> => {
      const conv = await client.createConversation({ cwd: workDir, kind: "agent", fullCodeMode: false });
      await client.runCommand({ conversationId: conv.id, name: "mark" });
      return conv.id;
    };
    const cachedStatus = async (id: string): Promise<string | undefined> => {
      let status: string | undefined;
      const watch = await client.watch({ conversationId: id }, { onUiState: (state) => { status = state.statuses.mark; } });
      await new Promise((resolve) => setTimeout(resolve, 40));
      await watch.stop();
      return status;
    };

    const ids: string[] = [];
    for (let i = 0; i < MAX_CACHED_UI_STATES; i += 5) {
      const batch = Math.min(5, MAX_CACHED_UI_STATES - i);
      ids.push(...await Promise.all(Array.from({ length: batch }, () => mark())));
    }
    expect(ids).toHaveLength(MAX_CACHED_UI_STATES);
    const [oldest, secondOldest] = ids as [string, string];

    expect(await cachedStatus(oldest)).toBe("set");

    await mark();

    expect(await cachedStatus(oldest)).toBe("set");
    expect(await cachedStatus(secondOldest)).toBeUndefined();
  }, 120_000);

  it("prunes excess or aged terminal rows in DaemonIndexDb while keeping active rows", async () => {
    const { DaemonIndexDb } = await import("../src/daemon/index-db.js");
    const dbDir = makeTempDir("pf-index-prune-");
    const db = await DaemonIndexDb.open(path.join(dbDir, "index.sqlite"));
    cleanups.push(() => db.close());

    const base = 1_700_000_000_000;
    const makeRow = (
      id: string,
      status: "running" | "waiting" | "completed" | "failed" | "stopped",
      updatedAt: number,
      kind: "agent" | "session" | "actor" = "agent",
    ) => ({
      id,
      shardId: 0,
      durableId: id,
      kind,
      name: id,
      cwd: dbDir,
      status,
      fullCodeMode: true,
      turns: 1,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      createdAt: updatedAt,
      updatedAt,
    });

    db.upsert(makeRow("active-run", "running", base));
    db.upsert(makeRow("active-wait", "waiting", base + 1));
    db.upsert(makeRow("kept-session", "stopped", base + 1, "session"));
    db.upsert(makeRow("kept-actor", "failed", base + 1, "actor"));
    db.upsert(makeRow("done-old", "completed", base + 2));
    db.upsert(makeRow("fail-mid", "failed", base + 3));
    db.upsert(makeRow("stop-new", "stopped", base + 4));

    const pruned = db.pruneTerminal({ maxTerminalRows: 1, now: base + 10 });
    expect(pruned).toBe(2);
    expect(db.get("active-run")?.status).toBe("running");
    expect(db.get("active-wait")?.status).toBe("waiting");
    expect(db.get("kept-session")?.status).toBe("stopped");
    expect(db.get("kept-actor")?.status).toBe("failed");
    expect(db.get("stop-new")?.status).toBe("stopped");
    expect(db.get("done-old")).toBeUndefined();
    expect(db.get("fail-mid")).toBeUndefined();

    const aged = db.pruneTerminal({ maxAgeMs: 1_000, now: base + 5_000 });
    expect(aged).toBe(1);
    expect(db.get("stop-new")).toBeUndefined();
    expect(db.get("active-run")?.status).toBe("running");
    expect(db.get("active-wait")?.status).toBe("waiting");
    expect(db.get("kept-session")?.status).toBe("stopped");
    expect(db.get("kept-actor")?.status).toBe("failed");
  });

  it("rejects out-of-range explicit shardId and oversized HostNdjsonDecoder frames", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    const { client } = await startTestDaemon(offline, { maxShards: 2 });
    await expect(
      client.createConversation({ cwd: makeTempDir("pf-bad-shard-"), shardId: 5 }),
    ).rejects.toThrow(/Invalid shard route/);

    const { HostNdjsonDecoder } = await import("../src/cli/host/protocol.js");
    const decoder = new HostNdjsonDecoder(16);
    expect(() => decoder.push(`${JSON.stringify({ type: "ok", pad: "0123456789abcdef" })}\n`)).toThrow(/exceeded 16 bytes/);
    const decoderPartial = new HostNdjsonDecoder(16);
    expect(() => decoderPartial.push('{"type":"too_long_partial_line"')).toThrow(/exceeded 16 bytes/);
  });

  it("reconfigures existing conversations with updateIfExists, persists delete tombstones across restart, and reconciles stale active rows on boot", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    const root = makeTempDir("pf-tombstone-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = makeTempDir("pf-tombstone-work-");

    const server1 = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
      maxShards: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    const client1 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
    });
    expect(client1).toBeDefined();

    const created = await client1!.createConversation({
      id: "actor:tomb-1",
      kind: "actor",
      name: "alpha",
      cwd: workDir,
      systemPrompt: "v1",
      tools: ["read"],
    });
    expect(created.name).toBe("alpha");

    const updated = await client1!.createConversation({
      id: "actor:tomb-1",
      kind: "actor",
      name: "alpha-v2",
      cwd: workDir,
      systemPrompt: "v2",
      tools: ["read", "grep"],
      updateIfExists: true,
    });
    expect(updated.id).toBe("actor:tomb-1");
    expect(updated.name).toBe("alpha-v2");

    // Seed an active row directly into shard0 index simulation by submitting a session or deleting actor.
    expect(await client1!.deleteConversation("actor:tomb-1")).toEqual({ conversationId: "actor:tomb-1", deleted: true });
    await expect(client1!.getConversation("actor:tomb-1")).rejects.toThrow(/Unknown daemon conversation/);

    const staleSession = await client1!.createConversation({ cwd: workDir, kind: "session", name: "stale-sess" });
    client1!.close();
    await server1.close();

    // Simulate an unclean shutdown leaving stale active status in index.sqlite before restart.
    const { DaemonIndexDb } = await import("../src/daemon/index-db.js");
    const rawDb = await DaemonIndexDb.open(path.join(stateDir, "index.sqlite"));
    rawDb.patch(staleSession.id, { status: "running", updatedAt: Date.now() });
    rawDb.close();

    const server2 = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
      maxShards: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server2.close());
    const client2 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
    });
    cleanups.push(() => client2!.close());

    // Deleted conversation must stay deleted across shard rehydration and index rebuild.
    await expect(client2!.getConversation("actor:tomb-1")).rejects.toThrow(/Unknown daemon conversation/);
    const recovered = await client2!.getConversation(staleSession.id);
    expect(recovered.status).toBe("idle");
  });
});
