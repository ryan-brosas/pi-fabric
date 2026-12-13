import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";

const managers: AgentManager[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.allSettled(managers.splice(0).map((manager) => manager.close()));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const writeRateLimitWorker = (dir: string): string => {
  const file = path.join(dir, "rate-limit-worker.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import path from "node:path";
const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i].slice(2), process.argv[i + 1]);
}
const statusFile = args.get("status-file");
const model = args.get("model") ?? "";
const logFile = path.join(path.dirname(statusFile), "models.jsonl");
fs.appendFileSync(logFile, JSON.stringify({ model }) + "\\n");
const failFirst = model === "provider/primary";
const now = Date.now();
fs.writeFileSync(statusFile, JSON.stringify({
  id: args.get("id"),
  name: args.get("name"),
  task: fs.readFileSync(args.get("task-file"), "utf8"),
  status: failFirst ? "failed" : "completed",
  runner: args.get("runner") ?? "pi",
  transport: args.get("transport"),
  cwd: args.get("cwd"),
  startedAt: now,
  updatedAt: now,
  finishedAt: now,
  turns: failFirst ? 0 : 1,
  toolCalls: 0,
  text: failFirst ? "" : "recovered on " + model,
  ...(failFirst ? { error: "429 Too Many Requests: rate limit exceeded" } : {}),
  usage: failFirst
    ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
    : { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
}));
`,
  );
  return file;
};

describe("agent startup model failover", () => {
  it("switches to the next fallbackModels target on retryable 429/503 startup failures", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-failover-"));
    roots.push(root);
    const workerPath = writeRateLimitWorker(root);
    const seenPrepare: string[] = [];
    const manager = new AgentManager(
      process.cwd(),
      { ...DEFAULT_FABRIC_CONFIG.agents, budgetUsd: 0, sessionExport: false },
      {
        workerPath,
        runRoot: root,
        preparePiModel: async (model) => {
          if (model) seenPrepare.push(model);
          return model;
        },
      },
    );
    managers.push(manager);

    const result = await manager.run({
      task: "Run with failover",
      runner: "pi",
      model: "provider/primary",
      fallbackModels: ["provider/secondary", "provider/tertiary"],
      transport: "process",
    });

    expect(result.status).toBe("completed");
    expect(result.text).toBe("recovered on provider/secondary");
    expect(seenPrepare).toEqual(["provider/primary", "provider/secondary"]);
  });

  it("never fails over an exact-pinned model even if fallbackModels is present", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-failover-exact-"));
    roots.push(root);
    const workerPath = writeRateLimitWorker(root);
    const seenPrepare: string[] = [];
    const manager = new AgentManager(
      process.cwd(),
      { ...DEFAULT_FABRIC_CONFIG.agents, budgetUsd: 0, sessionExport: false },
      {
        workerPath,
        runRoot: root,
        preparePiModel: async (model) => {
          if (model) seenPrepare.push(model);
          return model;
        },
      },
    );
    managers.push(manager);

    const result = await manager.run({
      task: "Run pinned",
      runner: "pi",
      model: "provider/primary",
      modelMatch: "exact",
      fallbackModels: ["provider/secondary"],
      transport: "process",
    });

    expect(result.status).toBe("failed");
    expect(seenPrepare.every((m) => m === "provider/primary")).toBe(true);
  });
});
