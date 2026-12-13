import "./fixtures/conversation-host.js";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FabricConversationState,
  FabricConversationView,
  type FabricConversationOptions,
  type FabricConversationTarget,
} from "../src/ui/conversation.js";
import { assistantMessage, nativeTranscript, userMessage } from "./fixtures/native-conversation.js";

initTheme("dark", false);
const theme = {
  fg: (_color: string, value: string) => value,
  bg: (_color: string, value: string) => value,
  bold: (value: string) => value,
} as unknown as Theme;

const views: FabricConversationView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.dispose();
  vi.restoreAllMocks();
});

const tick = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function setup(overrides: Partial<FabricConversationOptions> = {}) {
  const state = new FabricConversationState();
  const targets: FabricConversationTarget[] = [
    {
      id: "actor-1",
      name: "advisor",
      kind: "actor",
      model: "openai/gpt-5",
      status: "idle",
      canSteer: true,
      canFollowUp: true,
      canStop: false,
    },
  ];
  const transcript = nativeTranscript([userMessage("hello"), assistantMessage("hi")]);
  const send = vi.fn(async () => ({}));
  const stop = vi.fn(async () => ({}));
  const close = vi.fn();
  const tui = { mode: "regular", terminal: { rows: 25, columns: 100, write: vi.fn() }, requestRender: vi.fn() } as unknown as TUI;
  const view = new FabricConversationView(tui, theme, {
    state,
    targets: () => targets,
    initialTargetId: "actor-1",
    transcript: () => transcript,
    loadOlder: () => false,
    loadNewer: () => false,
    loadLatest: () => false,
    send,
    stop,
    close,
    copyToClipboard: vi.fn(async () => {}),
    appearance: { editorPaddingX: 0, outputPad: 1, copyOnSelect: false },
    ...overrides,
  });
  views.push(view);
  const render = () => view.render(100).map(stripTerminalSequences).join("\n");
  const command = (text: string) => {
    state.view(state.selectedId!).draft = text;
    render();
    view.handleInput("\r");
  };
  return { view, state, send, command, render };
}

describe("wave 4 focused conversation /model, /diff, and /merge commands", () => {
  it("handles bare /model inspection and /model <spec> switching locally without forwarding to send()", async () => {
    const setModel = vi.fn(async (_id: string, model: string) => `Switched advisor to ${model}`);
    const h = setup({ setModel });

    h.command("/model");
    await tick();
    expect(h.render()).toContain("Current model for advisor: openai/gpt-5");
    expect(setModel).not.toHaveBeenCalled();

    h.command("/model anthropic/claude-sonnet-4-6");
    await tick();
    expect(setModel).toHaveBeenCalledWith("actor-1", "anthropic/claude-sonnet-4-6");
    expect(h.render()).toContain("Switched advisor to anthropic/claude-sonnet-4-6");
    expect(h.send).not.toHaveBeenCalled();
    expect(h.state.view("actor-1").promptHistory?.slice(-2)).toEqual(["/model", "/model anthropic/claude-sonnet-4-6"]);
  });

  it("handles /model errors and unavailable callbacks cleanly", async () => {
    const bare = setup();
    bare.command("/model openai/gpt-5.4");
    await tick();
    expect(bare.render()).toContain("Model switching unavailable for advisor");

    const failing = setup({
      setModel: async () => {
        throw new Error("one-shot agents cannot switch models");
      },
    });
    failing.command("/model openai/gpt-5.4");
    await tick();
    expect(failing.render()).toContain("Model switch failed: one-shot agents cannot switch models");
  });

  it("handles /diff summaries and unavailable errors locally", async () => {
    const bare = setup();
    bare.command("/diff");
    await tick();
    expect(bare.render()).toContain("Worktree diff unavailable for advisor");

    const worktreeDiff = vi.fn(async () => ({
      summary: "2 changed, 1 untracked on feat/worker",
      diff: "diff --git a/foo.ts b/foo.ts\n+const ok = true;",
    }));
    const h = setup({ worktreeDiff });
    h.command("/diff");
    await tick();
    expect(worktreeDiff).toHaveBeenCalledWith("actor-1");
    expect(h.render()).toContain("2 changed, 1 untracked on feat/worker");
    expect(h.render()).toContain("+const ok = true;");
    expect(h.send).not.toHaveBeenCalled();
  });

  it("requires 2-step Enter confirmation for /merge and cancels on Esc", async () => {
    const bare = setup();
    bare.command("/merge");
    expect(bare.render()).toContain("Worktree merge unavailable for advisor");

    const worktreeMerge = vi.fn(async () => ({ summary: "Merged feat/worker into main (ff-only)" }));
    const h = setup({ worktreeMerge });

    h.command("/merge");
    expect(worktreeMerge).not.toHaveBeenCalled();
    expect(h.render()).toContain("Press enter again to merge advisor's worktree");

    h.view.handleInput("\x1b");
    expect(worktreeMerge).not.toHaveBeenCalled();
    expect(h.render()).toContain("Merge cancelled");

    h.command("/merge");
    h.view.handleInput("\r");
    await tick();
    expect(worktreeMerge).toHaveBeenCalledWith("actor-1");
    expect(h.render()).toContain("Merged feat/worker into main (ff-only)");
    expect(h.send).not.toHaveBeenCalled();

    const parkedMerge = vi.fn(async () => ({
      summary: "Merge not completed for feat/worker → main · parked (dirty_parent) · Target repository has uncommitted tracked changes",
    }));
    const parked = setup({ worktreeMerge: parkedMerge });
    parked.command("/merge");
    parked.view.handleInput("\r");
    await tick();
    expect(parked.render()).toContain("parked (dirty_parent)");
  });
});
