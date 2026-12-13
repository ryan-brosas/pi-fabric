import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type AgentSeedMode = "task" | "branch" | "snippet" | "context-pack";

export const DEFAULT_SEED_MESSAGES = 12;
const MAX_SEED_MESSAGES = 50;
const MAX_SNIPPET_MESSAGE_CHARS = 4_000;
const DEFAULT_CONTEXT_PACK_CHARS = 6_000;
const MAX_CONTEXT_PACK_GOAL_CHARS = 1_200;
const MAX_CONTEXT_PACK_CARRY_ITEMS = 12;
const MAX_CONTEXT_PACK_FILES = 24;
const MAX_CONTEXT_PACK_ERRORS = 4;
const MAX_CONTEXT_PACK_ERROR_CHARS = 400;
const MAX_CONTEXT_PACK_CONCLUSIONS = 2;
const MAX_CONTEXT_PACK_CONCLUSION_CHARS = 900;

export const checkedSeed = (
  seed: unknown,
  seedMessages: unknown,
): { seed: AgentSeedMode; seedMessages: number } => {
  if (
    seed !== undefined &&
    seed !== "task" &&
    seed !== "branch" &&
    seed !== "snippet" &&
    seed !== "context-pack"
  ) {
    throw new Error('seed must be "task", "branch", "snippet", or "context-pack"');
  }
  if (seedMessages !== undefined) {
    if (seed !== "snippet") throw new Error('seedMessages applies only to seed: "snippet"');
    if (
      typeof seedMessages !== "number" ||
      !Number.isInteger(seedMessages) ||
      seedMessages < 1 ||
      seedMessages > MAX_SEED_MESSAGES
    ) {
      throw new Error(`seedMessages must be an integer from 1 to ${MAX_SEED_MESSAGES}`);
    }
  }
  return {
    seed: seed ?? "task",
    seedMessages: (seedMessages as number | undefined) ?? DEFAULT_SEED_MESSAGES,
  };
};

type MessageEntry = Extract<SessionEntry, { type: "message" }>;

const isMessage = (entry: SessionEntry): entry is MessageEntry => entry.type === "message";

const toolCallIds = (entry: MessageEntry): string[] => {
  const message = entry.message as { role: string; content?: unknown };
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content
    .filter((part): part is { type: "toolCall"; id: string } =>
      typeof part === "object" && part !== null &&
      (part as { type?: unknown }).type === "toolCall" &&
      typeof (part as { id?: unknown }).id === "string")
    .map((part) => part.id);
};

/**
 * The caller branch up to its last completed turn. The in-flight fabric_exec
 * assistant turn (and any later partial results) is the newest assistant entry
 * with an unresolved tool call after the latest user message; the prefix ends
 * just before it. Older orphans belong to history and are kept as-is.
 */
export const completedBranchPrefix = (branch: readonly SessionEntry[]): SessionEntry[] => {
  const resolved = new Set<string>();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (!isMessage(entry)) continue;
    const message = entry.message as { role: string; toolCallId?: unknown };
    if (message.role === "user") break;
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      resolved.add(message.toolCallId);
      continue;
    }
    if (toolCallIds(entry).some((id) => !resolved.has(id))) return branch.slice(0, index);
  }
  return [...branch];
};

const messageText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      typeof part === "object" && part !== null &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string")
    .map((part) => part.text)
    .join("\n");
};

/**
 * Prefix the task with the last `count` user/assistant text messages. Tool
 * calls, tool results, thinking, and images are dropped; each message is
 * truncated deterministically.
 */
export const snippetTask = (
  branch: readonly SessionEntry[],
  count: number,
  task: string,
): string => {
  const messages: string[] = [];
  for (const entry of completedBranchPrefix(branch)) {
    if (!isMessage(entry)) continue;
    const message = entry.message as { role: string; content?: unknown };
    if (message.role !== "user" && message.role !== "assistant") continue;
    let text = messageText(message.content).trim();
    if (!text) continue;
    if (text.length > MAX_SNIPPET_MESSAGE_CHARS) text = `${text.slice(0, MAX_SNIPPET_MESSAGE_CHARS)}…`;
    messages.push(`[${message.role}]\n${text}`);
  }
  const recent = messages.slice(-count);
  if (recent.length === 0) return task;
  return [
    `<inherited-conversation messages="${recent.length}">`,
    recent.join("\n\n"),
    "</inherited-conversation>",
    "",
    "Task:",
    task,
  ].join("\n");
};

interface ContextPack {
  goal?: string;
  carry: string[];
  files: string[];
  errors: string[];
  conclusions: string[];
  verifyCommand?: string;
}

export interface ContextPackOptions {
  maxChars?: number;
  verifyCommand?: string;
}

const truncateContextText = (text: string, maxChars: number): string => {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, Math.max(0, maxChars));
  return `${clean.slice(0, maxChars - 1)}…`;
};

const FILE_TOOL_NAMES = new Set(["read", "edit", "write"]);

const extractToolPaths = (
  toolName: string | undefined,
  args: unknown,
): string[] => {
  if (!toolName || !FILE_TOOL_NAMES.has(toolName) || typeof args !== "object" || args === null) {
    return [];
  }
  const record = args as Record<string, unknown>;
  const rawPath = record.path ?? record.file_path ?? record.filePath;
  if (typeof rawPath !== "string") return [];
  const trimmed = rawPath.replace(/^@/, "").trim();
  return trimmed ? [trimmed] : [];
};

const toolResultText = (content: unknown): string => {
  if (typeof content === "string") return content.trim();
  return messageText(content).trim();
};

const extractCarryItems = (data: unknown): string[] => {
  if (typeof data === "string") {
    const trimmed = data.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(data)) {
    return data.flatMap((entry) => extractCarryItems(entry));
  }
  if (typeof data === "object" && data !== null) {
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec.items)) return extractCarryItems(rec.items);
    if (Array.isArray(rec.facts)) return extractCarryItems(rec.facts);
    if (typeof rec.text === "string" && rec.text.trim()) return [rec.text.trim()];
    if (typeof rec.fact === "string" && rec.fact.trim()) return [rec.fact.trim()];
  }
  return [];
};

const buildPackFromMessages = (
  messages: ReadonlyArray<{
    role?: unknown;
    content?: unknown;
    toolName?: unknown;
    isError?: unknown;
  }>,
  carryItems: readonly string[],
  options: ContextPackOptions = {},
): ContextPack => {
  let goal: string | undefined;
  const files: string[] = [];
  const seenFiles = new Set<string>();
  const errors: string[] = [];
  const conclusions: string[] = [];

  for (const msg of messages) {
    if (msg.role === "user") {
      const text = messageText(msg.content).trim();
      if (text) goal = truncateContextText(text, MAX_CONTEXT_PACK_GOAL_CHARS);
      continue;
    }
    if (msg.role === "assistant") {
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (typeof part !== "object" || part === null) continue;
          const record = part as { type?: unknown; name?: unknown; arguments?: unknown };
          if (record.type === "toolCall" && typeof record.name === "string") {
            for (const filePath of extractToolPaths(record.name, record.arguments)) {
              if (!seenFiles.has(filePath) && files.length < MAX_CONTEXT_PACK_FILES) {
                seenFiles.add(filePath);
                files.push(filePath);
              }
            }
          }
        }
      }
      const text = messageText(msg.content).trim();
      if (text) conclusions.push(truncateContextText(text, MAX_CONTEXT_PACK_CONCLUSION_CHARS));
      continue;
    }
    if (msg.role === "toolResult" && msg.isError === true) {
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
      const text = toolResultText(msg.content);
      if (text) {
        errors.push(`${toolName}: ${truncateContextText(text, MAX_CONTEXT_PACK_ERROR_CHARS)}`);
      }
    }
  }

  const dedupedCarry: string[] = [];
  const seenCarry = new Set<string>();
  for (const item of carryItems) {
    const clean = item.trim();
    if (!clean || seenCarry.has(clean)) continue;
    seenCarry.add(clean);
    dedupedCarry.push(clean);
  }

  const verifyCommand = options.verifyCommand?.trim() ? options.verifyCommand.trim() : undefined;
  return {
    ...(goal ? { goal } : {}),
    carry: dedupedCarry.slice(-MAX_CONTEXT_PACK_CARRY_ITEMS),
    files,
    errors: errors.slice(-MAX_CONTEXT_PACK_ERRORS),
    conclusions: conclusions.slice(-MAX_CONTEXT_PACK_CONCLUSIONS),
    ...(verifyCommand ? { verifyCommand } : {}),
  };
};

const buildContextPack = (
  branch: readonly SessionEntry[],
  options: ContextPackOptions = {},
): ContextPack => {
  const prefix = completedBranchPrefix(branch);
  const messages: Array<{ role?: unknown; content?: unknown; toolName?: unknown; isError?: unknown }> = [];
  const carryItems: string[] = [];

  for (const entry of prefix) {
    if (entry.type === "custom" && (entry as { customType?: unknown }).customType === "pi-fabric-compact-carry") {
      carryItems.push(...extractCarryItems((entry as { data?: unknown }).data));
      continue;
    }
    if (!isMessage(entry)) continue;
    messages.push(entry.message as { role?: unknown; content?: unknown; toolName?: unknown; isError?: unknown });
  }

  return buildPackFromMessages(messages, carryItems, options);
};

const formatContextPack = (
  pack: ContextPack,
  maxChars = DEFAULT_CONTEXT_PACK_CHARS,
): string => {
  const sections: string[] = [];
  if (pack.goal) sections.push(`Goal:\n${pack.goal}`);
  if (pack.carry.length > 0) sections.push(`Carry:\n${pack.carry.map((item) => `- ${item}`).join("\n")}`);
  if (pack.files.length > 0) sections.push(`Touched files:\n${pack.files.map((file) => `- ${file}`).join("\n")}`);
  if (pack.errors.length > 0) sections.push(`Recent errors:\n${pack.errors.map((err) => `- ${err}`).join("\n")}`);
  if (pack.conclusions.length > 0) sections.push(`Recent conclusions:\n${pack.conclusions.map((c) => `- ${c}`).join("\n")}`);
  if (pack.verifyCommand) sections.push(`Verify command:\n${pack.verifyCommand}`);

  if (sections.length === 0) return "";
  const open = "<context-pack>";
  const close = "</context-pack>";
  const innerBudget = Math.max(0, maxChars - open.length - close.length - 2);
  let body = sections.join("\n\n");
  if (body.length > innerBudget) {
    body = truncateContextText(body, innerBudget);
  }
  const rendered = `${open}\n${body}\n${close}`;
  return rendered.length <= maxChars ? rendered : rendered.slice(0, maxChars);
};

export const contextPackTask = (
  branch: readonly SessionEntry[],
  task: string,
  options: ContextPackOptions = {},
): string => {
  const pack = buildContextPack(branch, options);
  const formatted = formatContextPack(pack, options.maxChars ?? DEFAULT_CONTEXT_PACK_CHARS);
  if (!formatted) return task;
  return `${formatted}\n\nTask:\n${task}`;
};

export const contextPackFromDaemonEntries = (
  entries: readonly unknown[],
  task: string,
  options: ContextPackOptions = {},
): string => {
  const messages: Array<{ role?: unknown; content?: unknown; toolName?: unknown; isError?: unknown }> = [];
  const carryItems: string[] = [];

  for (const raw of entries) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as {
      type?: unknown;
      customType?: unknown;
      data?: unknown;
      model?: unknown;
      message?: unknown;
    };
    if (entry.type === "custom" && entry.customType === "pi-fabric-compact-carry") {
      carryItems.push(...extractCarryItems(entry.data));
      continue;
    }
    if (Array.isArray(entry.model)) {
      for (const m of entry.model) {
        if (typeof m === "object" && m !== null) {
          messages.push(m as { role?: unknown; content?: unknown; toolName?: unknown; isError?: unknown });
        }
      }
      continue;
    }
    if (typeof entry.message === "object" && entry.message !== null) {
      messages.push(entry.message as { role?: unknown; content?: unknown; toolName?: unknown; isError?: unknown });
      continue;
    }
    if ("role" in entry) {
      messages.push(entry as { role?: unknown; content?: unknown; toolName?: unknown; isError?: unknown });
    }
  }

  const pack = buildPackFromMessages(messages, carryItems, options);
  const formatted = formatContextPack(pack, options.maxChars ?? DEFAULT_CONTEXT_PACK_CHARS);
  if (!formatted) return task;
  return `${formatted}\n\nTask:\n${task}`;
};
