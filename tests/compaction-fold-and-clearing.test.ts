import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { normalizeEntries } from "../src/compaction/normalize.js";
import { extractCommandFamily, projectOutstanding } from "../src/compaction/projections.js";
import {
  applyCompactionFolds,
  COMPACTION_FOLD_ENTRY_TYPE,
  readCompactionFolds,
  summarizeFoldableMessages,
} from "../src/compaction/fold.js";
import { CompactController } from "../src/core/compact-controller.js";
import type { FabricInvocationContext } from "../src/protocol.js";
import { CompactProvider } from "../src/providers/compact-provider.js";

let seq = 0;
const nextId = (): string => `fold-e${++seq}`;
const ts = (): string => `2025-01-01T00:00:${String(seq % 60).padStart(2, "0")}Z`;

const user = (text: string): SessionMessageEntry => ({
  type: "message",
  id: nextId(),
  parentId: null,
  timestamp: ts(),
  message: { role: "user", content: text, timestamp: seq },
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

const toolResult = (toolCallId: string, toolName: string, text: string, isError: boolean): SessionMessageEntry => ({
  type: "message",
  id: nextId(),
  parentId: null,
  timestamp: ts(),
  message: {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: seq,
  },
});

const invocation = (branch: SessionEntry[]): FabricInvocationContext =>
  ({
    extensionContext: {
      sessionManager: {
        getBranch: () => branch,
      },
    },
  }) as unknown as FabricInvocationContext;

describe("smarter compaction failure clearing", () => {
  it("resolves failing edit/write when a later write/edit succeeds on the same canonical path", () => {
    const entries: SessionEntry[] = [
      assistantToolCall("c1", "edit", { path: "./src//app.ts", oldText: "a", newText: "b" }),
      toolResult("c1", "edit", "oldText not found", true),
      assistantToolCall("c2", "write", { path: "src/app.ts", content: "updated" }),
      toolResult("c2", "write", "wrote file", false),
    ];
    const events = normalizeEntries(entries);
    const lines = projectOutstanding(events);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("error records later resolved");
    expect(lines.some((line) => line.startsWith("- "))).toBe(false);
  });

  it("resolves failing shell command when a whitespace-equivalent retry succeeds", () => {
    const entries: SessionEntry[] = [
      assistantToolCall("b1", "bash", { command: "bun  run\t typecheck  " }),
      toolResult("b1", "bash", "exit 1", true),
      assistantToolCall("b2", "bash", { command: "bun run typecheck" }),
      toolResult("b2", "bash", "ok", false),
    ];
    const events = normalizeEntries(entries);
    const lines = projectOutstanding(events);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("error records later resolved");
  });

  it("extracts command families across package runners, compilers, linters, and test tools", () => {
    expect(extractCommandFamily("CI=1 bun run typecheck 2>&1 | tail -n 20")).toEqual({ family: "typecheck" });
    expect(extractCommandFamily("npx tsc --noEmit")).toEqual({ family: "typecheck" });
    expect(extractCommandFamily("tsc -p packages/core/tsconfig.json --noEmit")).toEqual({
      family: "typecheck",
      target: "packages/core/tsconfig.json",
    });
    expect(extractCommandFamily("bunx vitest run ./tests/compaction.test.ts")).toEqual({
      family: "test",
      target: "tests/compaction.test.ts",
    });
    expect(extractCommandFamily("pnpm --filter web build")).toEqual({ family: "build", target: "web" });
    expect(extractCommandFamily("npm test -- tests/foo.test.ts")).toEqual({
      family: "test",
      target: "tests/foo.test.ts",
    });
    expect(extractCommandFamily("pytest tests/test_auth.py")).toEqual({
      family: "test",
      target: "tests/test_auth.py",
    });
    expect(extractCommandFamily("cargo test -p kernel")).toEqual({ family: "test", target: "kernel" });
    expect(extractCommandFamily("cargo clippy")).toEqual({ family: "lint" });
    expect(extractCommandFamily("go test ./pkg/auth")).toEqual({ family: "test", target: "pkg/auth" });
    expect(extractCommandFamily("go test ./...")).toEqual({ family: "test" });
    expect(extractCommandFamily("jest tests/app.test.js")).toEqual({
      family: "test",
      target: "tests/app.test.js",
    });
    expect(extractCommandFamily("bun run lint")).toEqual({ family: "lint" });
    expect(extractCommandFamily("bun run check:fast")).toEqual({ family: "check" });
  });

  it("resolves targeted verification failures when a matching target or repo-wide check succeeds", () => {
    const resolvedEntries: SessionEntry[] = [
      assistantToolCall("t1", "bash", { command: "bunx vitest run tests/compaction.test.ts" }),
      toolResult("t1", "bash", "1 failed", true),
      assistantToolCall("t2", "bash", { command: "tsc -p packages/a/tsconfig.json --noEmit" }),
      toolResult("t2", "bash", "TS2322", true),
      assistantToolCall("t3", "bash", { command: "bun run check:fast" }),
      toolResult("t3", "bash", "all green", false),
    ];
    const resolvedLines = projectOutstanding(normalizeEntries(resolvedEntries));
    expect(resolvedLines).toHaveLength(1);
    expect(resolvedLines[0]).toContain("error records later resolved");

    const unrelatedEntries: SessionEntry[] = [
      assistantToolCall("u1", "bash", { command: "bunx vitest run tests/a.test.ts" }),
      toolResult("u1", "bash", "failed a", true),
      assistantToolCall("u2", "bash", { command: "bunx vitest run tests/b.test.ts" }),
      toolResult("u2", "bash", "passed b", false),
    ];
    const unrelatedLines = projectOutstanding(normalizeEntries(unrelatedEntries));
    expect(unrelatedLines.some((line) => line.includes("tests/a.test.ts"))).toBe(true);
    expect(unrelatedLines.some((line) => line.includes("error records later resolved"))).toBe(false);
  });
});

describe("reversible range folding and compact.fold", () => {
  it("preserves identity when no active folds apply and formats <acp>mNNNNN-mMMMMM</acp> safely", () => {
    const messages = [
      { role: "user", content: "start", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }], timestamp: 2 },
      { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [], timestamp: 3 },
      { role: "user", content: "next", timestamp: 4 },
    ];
    expect(applyCompactionFolds(messages, [])).toBe(messages);

    // Splitting an assistant toolCall from its toolResult is skipped cleanly.
    const splitFolded = applyCompactionFolds(messages, [{
      id: "fold-split",
      start: 0,
      end: 1,
      summary: "split",
      createdAt: 10,
      active: true,
    }]);
    expect(splitFolded).toBe(messages);

    const folded = applyCompactionFolds(messages, [{
      id: "fold-1",
      start: 1,
      end: 2,
      summary: "Read inspection exchange",
      createdAt: 10,
      active: true,
    }]);
    expect(folded).toHaveLength(3);
    expect(folded[1]).toMatchObject({
      role: "custom",
      customType: "pi-fabric-folded-range",
      display: false,
      content: '<acp>m00001-m00002</acp> Read inspection exchange [fold fold-1; restore via compact.fold({ restore: "fold-1" })]',
    });
  });

  it("supports create, list, restore, clear and fails closed without writer via compact.fold", async () => {
    const branch: SessionEntry[] = [user("goal")];
    const provider = new CompactProvider(new CompactController(), {
      appendEntry: (customType, data) => {
        branch.push({
          type: "custom",
          id: nextId(),
          parentId: null,
          timestamp: ts(),
          customType,
          data,
        } as SessionEntry);
      },
    });
    const context = invocation(branch);

    expect(await provider.invoke("fold", {}, context)).toEqual({ folds: [] });

    const created = await provider.invoke(
      "fold",
      { start: 0, end: 2, summary: "Exploratory scan" },
      context,
    ) as { fold: { id: string; active: boolean }; folds: unknown[] };
    expect(created.fold).toMatchObject({ id: "fold-1", start: 0, end: 2, summary: "Exploratory scan", active: true });
    expect(created.folds).toHaveLength(1);
    expect(readCompactionFolds(branch)).toHaveLength(1);

    await expect(
      provider.invoke("fold", { start: 1, end: 3, summary: "overlap" }, context),
    ).rejects.toThrow(/overlaps/);

    const restored = await provider.invoke("fold", { restore: "fold-1" }, context) as {
      restored: { id: string; active: boolean };
    };
    expect(restored.restored).toMatchObject({ id: "fold-1", active: false });

    const cleared = await provider.invoke("fold", { clear: true }, context) as {
      cleared: number;
      folds: unknown[];
    };
    expect(cleared).toEqual({ cleared: 0, folds: [] });

    const readOnly = new CompactProvider(new CompactController());
    expect(await readOnly.invoke("fold", {}, context)).toEqual({ folds: [] });
    await expect(
      readOnly.invoke("fold", { start: 0, end: 1, summary: "no writer" }, context),
    ).rejects.toThrow(/cannot persist/);
    expect(branch.some((entry) => entry.type === "custom" && entry.customType === COMPACTION_FOLD_ENTRY_TYPE)).toBe(true);
  });

  it("inspects real branch messages and enforces bounds + tool pairing at create time", async () => {
    const branch: SessionEntry[] = [user("goal")];
    const messages = [
      { role: "user", content: "Investigate module", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } }], timestamp: 2 },
      { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: "export const a = 1;" }], timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "Done checking." }], timestamp: 4 },
    ];
    const provider = new CompactProvider(new CompactController(), {
      appendEntry: (customType, data) => {
        branch.push({
          type: "custom",
          id: nextId(),
          parentId: null,
          timestamp: ts(),
          customType,
          data,
        } as SessionEntry);
      },
    });
    const ctxWithMessages = {
      extensionContext: {
        sessionManager: {
          getBranch: () => branch,
          buildSessionContext: () => ({ messages }),
        },
      },
    } as unknown as FabricInvocationContext;

    const inspected = await provider.invoke("fold", { inspect: true }, ctxWithMessages) as {
      folds: unknown[];
      messageCount: number;
      messages: Array<{ index: number; role: string; chars: number; preview: string; foldedBy?: string }>;
    };
    expect(inspected.folds).toEqual([]);
    expect(inspected.messageCount).toBe(4);
    expect(inspected.messages.map((m) => [m.index, m.role])).toEqual([
      [0, "user"],
      [1, "assistant"],
      [2, "toolResult"],
      [3, "assistant"],
    ]);

    await expect(
      provider.invoke("fold", { start: 0, end: 10, summary: "oob" }, ctxWithMessages),
    ).rejects.toThrow(/exceeds message count/);

    await expect(
      provider.invoke("fold", { start: 0, end: 1, summary: "split pair" }, ctxWithMessages),
    ).rejects.toThrow(/splits a toolCall from its toolResult/);

    await provider.invoke("fold", { start: 1, end: 2, summary: "Read a.ts" }, ctxWithMessages);
    const afterFold = await provider.invoke("fold", {}, ctxWithMessages) as {
      folds: Array<{ id: string }>;
      messageCount: number;
      messages: ReturnType<typeof summarizeFoldableMessages>;
    };
    expect(afterFold.folds).toHaveLength(1);
    expect(afterFold.messages[1]?.foldedBy).toBe("fold-1");
    expect(afterFold.messages[2]?.foldedBy).toBe("fold-1");
    expect(afterFold.messages[0]?.foldedBy).toBeUndefined();
  });
});
