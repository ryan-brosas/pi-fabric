import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { normalizeEntries } from "../src/compaction/normalize.js";
import { projectOutstanding } from "../src/compaction/projections.js";
import {
  applyCompactionFolds,
  COMPACTION_FOLD_ENTRY_TYPE,
  readCompactionFolds,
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
});
