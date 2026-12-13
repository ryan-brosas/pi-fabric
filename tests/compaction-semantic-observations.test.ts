import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPACTION_CARRY_ENTRY_TYPE } from "../src/compaction/carry.js";
import { registerCompactionHook } from "../src/compaction/hook.js";
import { normalizeEntries } from "../src/compaction/normalize.js";
import { project } from "../src/compaction/projections.js";
import { extractCompactionObservations, listObservations } from "../src/memory/observations.js";

let seq = 0;
const nextId = (): string => `sem-${++seq}`;
const ts = (): string => `2025-02-01T00:00:${String(seq % 60).padStart(2, "0")}Z`;

const user = (text: string): SessionMessageEntry => ({
  type: "message",
  id: nextId(),
  parentId: null,
  timestamp: ts(),
  message: { role: "user", content: text, timestamp: seq },
});

const assistantText = (text: string): SessionMessageEntry => ({
  type: "message",
  id: nextId(),
  parentId: null,
  timestamp: ts(),
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: seq,
  },
});

const assistantToolCall = (id: string, name: string, args: JsonObject): SessionMessageEntry => ({
  type: "message",
  id: nextId(),
  parentId: null,
  timestamp: ts(),
  message: {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args }],
    api: "anthropic",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: seq,
  },
});

const toolResult = (
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
  details?: JsonValue,
): SessionMessageEntry => ({
  type: "message",
  id: nextId(),
  parentId: null,
  timestamp: ts(),
  message: {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    ...(details !== undefined ? { details } : {}),
    isError,
    timestamp: seq,
  },
});

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("rich read-fact preservation", () => {
  it("captures line ranges and up to 6 top-level/exported symbols across languages and formats Read: lines", () => {
    const entries: SessionEntry[] = [
      assistantToolCall("r1", "read", { path: "src/app.ts", offset: 10, limit: 71 }),
      toolResult(
        "r1",
        "read",
        [
          "10:ab|export interface AppConfig {",
          "11:cd|  port: number;",
          "12:ef|}",
          "13:01|export async function startServer(cfg: AppConfig) {",
          "14:02|  const innerVar = 42;",
          "15:03|}",
          "16:04|export class Router {}",
          "17:05|export type RouteId = string;",
          "18:06|export enum Mode { Fast }",
          "19:07|export const DEFAULT_PORT = 8080;",
          "20:08|export function extraSeventh() {}",
        ].join("\n"),
      ),
      assistantToolCall("r2", "read", { path: "src/worker.py", offset: 25 }),
      toolResult(
        "r2",
        "read",
        [
          "async def run_worker(queue):",
          "    def inner_helper():",
          "        pass",
          "class WorkerState:",
          "    pass",
        ].join("\n"),
      ),
      assistantToolCall("r3", "read", { path: "src/lib.rs" }),
      toolResult(
        "r3",
        "read",
        [
          "pub struct Engine {}",
          "pub async fn execute_task() {}",
        ].join("\n"),
      ),
      assistantToolCall("r4", "read", { path: "src/main.go" }),
      toolResult(
        "r4",
        "read",
        [
          "type Server struct {}",
          "func (s *Server) Serve() {}",
        ].join("\n"),
      ),
      assistantToolCall("r5", "read", { path: "docs/notes.md" }),
      toolResult(
        "r5",
        "read",
        [
          "let us consider the type of error in class of 2025.",
          "function is described in prose only.",
        ].join("\n"),
      ),
    ];

    const events = normalizeEntries(entries);
    const readEvents = events.filter((event) => event.kind === "toolResult");
    expect(readEvents[0]).toMatchObject({
      lineRange: "L10-80",
      symbols: ["AppConfig", "startServer", "Router", "RouteId", "Mode", "DEFAULT_PORT"],
    });
    expect(readEvents[1]).toMatchObject({
      lineRange: "L25+",
      symbols: ["run_worker", "WorkerState"],
    });
    expect(readEvents[2]).toMatchObject({
      symbols: ["Engine", "execute_task"],
    });
    expect(readEvents[3]).toMatchObject({
      symbols: ["Server", "Serve"],
    });
    expect(readEvents[4]?.lineRange).toBeUndefined();
    expect(readEvents[4]?.symbols).toBeUndefined();

    const files = project(events).files;
    expect(files.some((line) => line.includes("src/app.ts (L10-80: AppConfig, startServer, Router, RouteId, Mode, DEFAULT_PORT) [entry"))).toBe(true);
    expect(files.some((line) => line.includes("src/worker.py (L25+: run_worker, WorkerState) [entry"))).toBe(true);
    expect(files.some((line) => line.includes("src/lib.rs (Engine, execute_task) [entry"))).toBe(true);
    expect(files.some((line) => line.includes("src/main.go (Server, Serve) [entry"))).toBe(true);
    const notesLine = files.find((line) => line.includes("docs/notes.md"));
    expect(notesLine).toMatch(/^\s+docs\/notes\.md \[entry /);
  });

  it("caps read symbol scan at 16 KiB, handles fabricOperation reads, and caps annotation at 100 chars", () => {
    const longPad = `${"// comment\n".repeat(1600)}`;
    const after16k = `${longPad}\nexport function beyond16k() {}\n`;
    const longNames = Array.from({ length: 6 }, (_, i) => `export function veryLongSymbolNameNumber${i}_abcdefghijklmnop() {}`).join("\n");

    const entries: SessionEntry[] = [
      assistantToolCall("r-big", "read", { path: "src/big.ts", offset: 1, limit: 200 }),
      toolResult("r-big", "read", after16k),
      assistantToolCall("r-long", "read", { path: "src/long.ts", offset: 1, limit: 50 }),
      toolResult("r-long", "read", longNames),
      assistantToolCall("f-1", "fabric_exec", { code: "await pi.read({ path: 'src/nested.ts' })" }),
      toolResult("f-1", "fabric_exec", "ok", false, {
        trace: {
          kind: "pi-fabric.execution",
          version: 1,
          outcome: "succeeded",
          phases: [],
          counts: {
            droppedValues: 0,
            truncatedValues: 0,
            redactedValues: 0,
            droppedOperations: 0,
          },
          operations: [
            {
              type: "call",
              sequence: 0,
              ref: "pi.read",
              provider: "pi",
              action: "read",
              args: { path: "src/nested.ts", offset: 5, limit: 16 },
              outcome: "succeeded",
              result: { text: "export function nestedHandler() {}" },
            },
          ],
        },
      }),
    ];

    const events = normalizeEntries(entries);
    const bigResult = events.find((e) => e.kind === "toolResult" && e.toolCallId === "r-big");
    expect(bigResult?.kind === "toolResult" && bigResult.symbols).toBeUndefined();

    const opEvent = events.find((e) => e.kind === "fabricOperation");
    expect(opEvent?.kind === "fabricOperation" && opEvent.lineRange).toBe("L5-20");
    expect(opEvent?.kind === "fabricOperation" && opEvent.symbols).toEqual(["nestedHandler"]);

    const files = project(events).files;
    const longLine = files.find((line) => line.includes("long.ts"))!;
    const parenStart = longLine.indexOf("(");
    const parenEnd = longLine.indexOf(") [entry");
    expect(parenStart).toBeGreaterThan(-1);
    expect(parenEnd - parenStart + 1).toBeLessThanOrEqual(100);
    expect(files.some((line) => line.includes("nested.ts (L5-20: nestedHandler)"))).toBe(true);
  });
});

describe("automatic compaction observation extraction & hook capture", () => {
  it("extracts up to 3 carry and resolved verification lessons and skips unresolved regressions", () => {
    const events = normalizeEntries([
      assistantToolCall("b1", "bash", { command: "bunx vitest run tests/compaction.test.ts" }),
      toolResult("b1", "bash", "1 failed", true),
      assistantToolCall("b2", "bash", { command: "bun run test:changed" }),
      toolResult("b2", "bash", "ok", false),
      assistantToolCall("b3", "bash", { command: "bun run typecheck" }),
      toolResult("b3", "bash", "error", true),
      assistantToolCall("b4", "bash", { command: "bun run typecheck" }),
      toolResult("b4", "bash", "ok", false),
      assistantToolCall("b5", "bash", { command: "bun run typecheck" }),
      toolResult("b5", "bash", "regressed", true),
    ]);

    const extracted = extractCompactionObservations(events, ["Preserve API boundary", "Never mutate main"]);
    expect(extracted).toHaveLength(3);
    expect(extracted[0]).toEqual({
      kind: "pattern",
      content: "Preserve API boundary",
      tags: ["auto", "compaction", "carry"],
    });
    expect(extracted[1]).toEqual({
      kind: "pattern",
      content: "Never mutate main",
      tags: ["auto", "compaction", "carry"],
    });
    expect(extracted[2]?.kind).toBe("fact");
    expect(extracted[2]?.tags).toEqual(["auto", "compaction", "resolved"]);
    expect(extracted[2]?.content).toContain("vitest run tests/compaction.test.ts");
    expect(extracted[2]?.content).toContain("bun run test:changed");
  });

  it("records project auto-observations during compactionHooks and respects opt-out env", () => {
    const root = makeTempDir("pi-fabric-compact-obs-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    let beforeCompact: ((event: SessionBeforeCompactEvent, ctx: ExtensionContext) => unknown) | undefined;
    const pi = {
      on(name: string, handler: unknown) {
        if (name === "session_before_compact") {
          beforeCompact = handler as typeof beforeCompact;
        }
      },
    } as unknown as ExtensionAPI;

    registerCompactionHook(pi, {
      getEngine: () => "fabric",
      getAgentDir: () => agentDir,
    });

    const branch: SessionEntry[] = [
      user("First turn goal"),
      {
        type: "custom",
        id: nextId(),
        parentId: null,
        timestamp: ts(),
        customType: COMPACTION_CARRY_ENTRY_TYPE,
        data: { version: 1, items: ["Always run bun run build before handoff"] },
      } as SessionEntry,
      assistantToolCall("b1", "bash", { command: "bun run lint" }),
      toolResult("b1", "bash", "lint failed", true),
      assistantToolCall("b2", "bash", { command: "bun run lint" }),
      toolResult("b2", "bash", "lint passed", false),
      assistantText("Checked and fixed lint."),
      user("Second turn request"),
    ];

    const event = {
      reason: "manual",
      branchEntries: branch,
      preparation: { tokensBefore: 20_000, settings: { reserveTokens: 2000, keepRecentTokens: 100 } },
    } as unknown as SessionBeforeCompactEvent;

    const ctx = {
      cwd,
      hasUI: false,
      sessionManager: { getSessionId: () => "sess-auto-1" },
    } as unknown as ExtensionContext;

    const firstRes = beforeCompact!(event, ctx);
    expect(firstRes).toMatchObject({ compaction: { summary: expect.any(String) } });

    const stored = listObservations({ agentDir, cwd, scope: "project" });
    expect(stored.total).toBe(2);
    expect(stored.observations.map((o) => o.content)).toContain("Always run bun run build before handoff");
    expect(stored.observations.some((o) => o.content.includes("bun run lint"))).toBe(true);
    expect(stored.observations.every((o) => o.sourceSessionId === "sess-auto-1")).toBe(true);

    beforeCompact!(event, ctx);
    expect(listObservations({ agentDir, cwd, scope: "project" }).total).toBe(2);

    vi.stubEnv("PI_FABRIC_AUTO_OBSERVATIONS", "0");
    const optOutBranch: SessionEntry[] = [
      user("Turn 1"),
      {
        type: "custom",
        id: nextId(),
        parentId: null,
        timestamp: ts(),
        customType: COMPACTION_CARRY_ENTRY_TYPE,
        data: { version: 1, items: ["Should not be recorded when disabled"] },
      } as SessionEntry,
      user("Turn 2"),
    ];
    beforeCompact!(
      {
        reason: "manual",
        branchEntries: optOutBranch,
        preparation: { tokensBefore: 20_000, settings: { reserveTokens: 2000, keepRecentTokens: 100 } },
      } as unknown as SessionBeforeCompactEvent,
      ctx,
    );
    expect(listObservations({ agentDir, cwd, scope: "project" }).total).toBe(2);
  });
});
