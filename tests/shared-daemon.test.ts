import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { FabricDaemonClient } from "../src/daemon/client.js";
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
    expect(afterRestart.conversations.length).toBe(6); // 5 original + 1 fork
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
      // Simulate async remote shard fork latency so all concurrent calls race while shards open.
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

    // Run 4 one-shot agents to completion so historical counts exceed shardSoftLimit on both shards.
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

    // With 0 live conversations, two fresh conversations should reuse shard 0 instead of spilling due to history.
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

    // Parallel burst of 3 creates should land on shards 0, 1, 2 (real forked workers for 1 & 2).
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

    // Simulate shard 1 crashing unexpectedly.
    process.kill(oldPid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 250));

    // A subsequent request pinned to shard 1 should transparently respawn it instead of staying bricked.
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

    // Setting bridgePiExtensions + loadPiExtensions MUST NOT silently collapse shards in-process!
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

  it("rejects oversized NDJSON frames even when terminated by newline", async () => {
    const { NdjsonDecoder } = await import("../src/daemon/protocol.js");
    const decoder = new NdjsonDecoder(64);
    const hugeValidJson = `${JSON.stringify({ type: "req", id: 1, method: "ping", pad: "x".repeat(200) })}\n`;
    expect(() => decoder.push(hugeValidJson)).toThrow(/exceeded 64 bytes/i);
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
    const client1 = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash: "completed01" });
    const conv = await client1!.createConversation({ cwd: workDir, name: "oneshot", kind: "agent" });
    await client1!.submit({ conversationId: conv.id, content: "run once" });
    const settled = await server1.waitForSettlement(conv.id, 10_000);
    expect(settled.status).toBe("done");
    expect((await client1!.getConversation(conv.id)).status).toBe("completed");
    client1!.close();
    await server1.close();

    // Cold restart against the exact same stateDir!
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
  });
});
