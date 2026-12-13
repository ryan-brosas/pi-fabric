/** Lazy reversible range-folding helpers for conversation context entries. */
import { acceptCompactionFoldRange } from "../verified/policy.js";

export const COMPACTION_FOLD_ENTRY_TYPE = "pi-fabric-context-fold";

export interface CompactionFoldRecord {
  id: string;
  start: number;
  end: number;
  summary: string;
  createdAt: number;
  active: boolean;
  owner?: string;
}

interface CompactionFoldEntryData {
  version: 1;
  folds: CompactionFoldRecord[];
  nextId?: number;
}

export interface CompactionFoldMutateArgs {
  start?: unknown;
  end?: unknown;
  summary?: unknown;
  restore?: unknown;
  clear?: unknown;
  inspect?: unknown;
}

export interface FoldableMessageSummary {
  index: number;
  role: string;
  chars: number;
  preview: string;
  foldedBy?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isValidFoldRecord = (value: unknown): value is CompactionFoldRecord =>
  isRecord(value) &&
  typeof value.id === "string" &&
  value.id.length > 0 &&
  typeof value.start === "number" &&
  Number.isSafeInteger(value.start) &&
  value.start >= 0 &&
  typeof value.end === "number" &&
  Number.isSafeInteger(value.end) &&
  value.end >= value.start &&
  typeof value.summary === "string" &&
  value.summary.length > 0 &&
  typeof value.createdAt === "number" &&
  typeof value.active === "boolean" &&
  (value.owner === undefined || (typeof value.owner === "string" && value.owner.length > 0));

const parseFoldNumericId = (id: string): number => {
  const match = /^fold-(\d+)$/.exec(id);
  if (!match) return 0;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
};

/** Reads the latest fold ledger and highest monotonic fold id across the session branch. */
export const readCompactionFoldLedger = (
  entries: readonly unknown[],
): { folds: CompactionFoldRecord[]; maxId: number } => {
  let maxId = 0;
  let latestFolds: CompactionFoldRecord[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (entry.type !== "custom" || entry.customType !== COMPACTION_FOLD_ENTRY_TYPE) continue;
    const data = entry.data as Partial<CompactionFoldEntryData> | undefined;
    if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.folds)) continue;
    const folds = data.folds.filter(isValidFoldRecord).map((fold) => ({ ...fold }));
    for (const fold of folds) {
      maxId = Math.max(maxId, parseFoldNumericId(fold.id));
    }
    if (typeof data.nextId === "number" && Number.isSafeInteger(data.nextId) && data.nextId > 1) {
      maxId = Math.max(maxId, data.nextId - 1);
    }
    latestFolds = folds;
  }
  return { folds: latestFolds, maxId };
};

/** Reads the latest fold ledger persisted on the current session branch. */
export const readCompactionFolds = (entries: readonly unknown[]): CompactionFoldRecord[] =>
  readCompactionFoldLedger(entries).folds;

const toolCallIdsOf = (message: unknown): string[] => {
  if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return [];
  const ids: string[] = [];
  for (const part of message.content) {
    if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && part.id.length > 0) {
      ids.push(part.id);
    }
  }
  return ids;
};

const toolResultCallIdOf = (message: unknown): string | undefined => {
  if (!isRecord(message) || message.role !== "toolResult") return undefined;
  return typeof message.toolCallId === "string" && message.toolCallId.length > 0 ? message.toolCallId : undefined;
};

const rangeBreaksToolPairing = (messages: readonly unknown[], start: number, end: number): boolean => {
  const callsInside = new Set<string>();
  const resultsInside = new Set<string>();
  for (let index = start; index <= end; index += 1) {
    const message = messages[index];
    for (const id of toolCallIdsOf(message)) callsInside.add(id);
    const resultId = toolResultCallIdOf(message);
    if (resultId) resultsInside.add(resultId);
  }
  for (const resultId of resultsInside) {
    if (!callsInside.has(resultId)) return true;
  }
  if (callsInside.size === 0) return false;
  for (let index = 0; index < messages.length; index += 1) {
    if (index >= start && index <= end) continue;
    const resultId = toolResultCallIdOf(messages[index]);
    if (resultId && callsInside.has(resultId)) return true;
  }
  return false;
};

const formatFoldRangeTag = (start: number, end: number): string =>
  `<acp>m${String(start).padStart(5, "0")}-m${String(end).padStart(5, "0")}</acp>`;

const messageTextSummary = (message: unknown): { chars: number; preview: string } => {
  if (!isRecord(message)) return { chars: 0, preview: "" };
  let chars = 0;
  let rawPreview = "";
  const content = message.content;
  if (typeof content === "string") {
    chars = content.length;
    rawPreview = content;
  } else if (Array.isArray(content)) {
    const previewParts: string[] = [];
    for (const part of content) {
      if (!isRecord(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        chars += part.text.length;
        previewParts.push(part.text);
      } else if (part.type === "toolCall" && typeof part.name === "string") {
        let argLen = 0;
        try {
          argLen = part.arguments !== undefined ? JSON.stringify(part.arguments).length : 0;
        } catch {
          argLen = 0;
        }
        chars += part.name.length + argLen;
        previewParts.push(`[toolCall ${part.name}]`);
      } else if (part.type === "thinking") {
        if (typeof part.thinking === "string") chars += part.thinking.length;
        previewParts.push("[thinking]");
      } else if (part.type === "image") {
        previewParts.push("[image]");
      }
    }
    rawPreview = previewParts.join(" ");
  } else if (typeof message.summary === "string") {
    chars = message.summary.length;
    rawPreview = message.summary;
  } else if (typeof message.command === "string") {
    chars = message.command.length;
    rawPreview = message.command;
  }
  const collapsed = rawPreview.replace(/\s+/g, " ").trim();
  const preview = collapsed.length > 100 ? `${collapsed.slice(0, 99)}…` : collapsed;
  return { chars, preview };
};

/** Summarizes real branch message indices and active fold coverage for compact.fold inspection. */
export const summarizeFoldableMessages = (
  messages: readonly unknown[],
  folds: readonly CompactionFoldRecord[],
  limit = 40,
): FoldableMessageSummary[] => {
  const cap = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 40;
  const count = Math.min(messages.length, cap);
  const activeFolds = folds.filter((fold) => fold.active);
  const summaries: FoldableMessageSummary[] = [];
  for (let index = 0; index < count; index += 1) {
    const msg = messages[index];
    const role = isRecord(msg) && typeof msg.role === "string" && msg.role ? msg.role : "unknown";
    const { chars, preview } = messageTextSummary(msg);
    const foldedBy = activeFolds.find((fold) => index >= fold.start && index <= fold.end)?.id;
    summaries.push({
      index,
      role,
      chars,
      preview,
      ...(foldedBy ? { foldedBy } : {}),
    });
  }
  return summaries;
};

/** Replaces active, non-overlapping, pairing-safe ranges with `<acp>` summary messages. */
export const applyCompactionFolds = <T>(
  messages: readonly T[],
  folds: readonly CompactionFoldRecord[],
): T[] => {
  const active = folds
    .filter((fold) => fold.active)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  if (active.length === 0 || messages.length === 0) return messages as T[];

  const applicable: CompactionFoldRecord[] = [];
  let lastEnd = -1;
  for (const fold of active) {
    if (fold.start < 0 || fold.end < fold.start || fold.end >= messages.length) continue;
    if (fold.start <= lastEnd) continue;
    if (rangeBreaksToolPairing(messages, fold.start, fold.end)) continue;
    applicable.push(fold);
    lastEnd = fold.end;
  }
  if (applicable.length === 0) return messages as T[];

  const output: unknown[] = [];
  let cursor = 0;
  for (const fold of applicable) {
    while (cursor < fold.start) {
      output.push(messages[cursor]);
      cursor += 1;
    }
    const endMessage = messages[fold.end];
    const timestamp = isRecord(endMessage) && typeof endMessage.timestamp === "number"
      ? endMessage.timestamp
      : fold.createdAt;
    output.push({
      role: "custom",
      customType: "pi-fabric-folded-range",
      content: `${formatFoldRangeTag(fold.start, fold.end)} ${fold.summary} [fold ${fold.id}; restore via compact.fold({ restore: "${fold.id}" })]`,
      display: false,
      timestamp,
    });
    cursor = fold.end + 1;
  }
  while (cursor < messages.length) {
    output.push(messages[cursor]);
    cursor += 1;
  }
  return output as T[];
};

export interface CompactionFoldMutationResult {
  mutated: boolean;
  folds: CompactionFoldRecord[];
  fold?: CompactionFoldRecord;
  restored?: CompactionFoldRecord;
  cleared?: number;
  nextId?: number;
}

/** Validates and applies one list/create/restore/clear fold transition under the foldRange proof kernel. */
export const mutateCompactionFolds = (
  existing: readonly CompactionFoldRecord[],
  args: CompactionFoldMutateArgs,
  options: {
    messageCount?: number;
    messages?: readonly unknown[];
    owner?: string;
    prevMaxId?: number;
  } = {},
): CompactionFoldMutationResult => {
  let prevMaxId = Math.max(0, options.prevMaxId ?? 0);
  for (const fold of existing) {
    prevMaxId = Math.max(prevMaxId, parseFoldNumericId(fold.id));
  }
  const hasCreate = args.start !== undefined || args.end !== undefined || args.summary !== undefined;
  const hasRestore = args.restore !== undefined;
  const hasClear = args.clear !== undefined;
  if (!hasCreate && !hasRestore && !hasClear) {
    return { mutated: false, folds: existing.map((fold) => ({ ...fold })), nextId: prevMaxId + 1 };
  }
  if ([hasCreate, hasRestore, hasClear].filter(Boolean).length > 1) {
    throw new Error("Invalid compact.fold arguments: specify only one of create (start/end/summary), restore, or clear");
  }
  if (hasClear) {
    if (args.clear !== true) {
      throw new Error("Invalid compact.fold arguments: clear must be true");
    }
    if (options.owner !== undefined) {
      const foreign = existing.find((fold) => fold.owner !== undefined && fold.owner !== options.owner);
      if (foreign) {
        throw new Error(`Cannot clear compact.fold ${foreign.id}: owned by ${foreign.owner}`);
      }
    }
    const cleared = existing.filter((fold) => fold.active).length;
    return { mutated: existing.length > 0, folds: [], cleared, nextId: prevMaxId + 1 };
  }
  if (hasRestore) {
    if (typeof args.restore !== "string" || !args.restore.trim()) {
      throw new Error("Invalid compact.fold arguments: restore must be a fold id string");
    }
    const targetId = args.restore.trim();
    const matchIndex = existing.findIndex((fold) => fold.id === targetId);
    if (matchIndex < 0) {
      throw new Error(`Unknown compact.fold id: ${targetId}`);
    }
    const target = existing[matchIndex]!;
    if (options.owner !== undefined && target.owner !== undefined && target.owner !== options.owner) {
      throw new Error(`Cannot restore compact.fold ${target.id}: owned by ${target.owner}`);
    }
    if (!target.active) {
      return {
        mutated: false,
        folds: existing.map((fold) => ({ ...fold })),
        restored: { ...target },
        nextId: prevMaxId + 1,
      };
    }
    const restored: CompactionFoldRecord = { ...target, active: false };
    const folds = existing.map((fold, index) => (index === matchIndex ? restored : { ...fold }));
    return { mutated: true, folds, restored, nextId: prevMaxId + 1 };
  }

  const start = args.start;
  const end = args.end;
  const summary = args.summary;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0) {
    throw new Error("Invalid compact.fold arguments: start must be a non-negative integer");
  }
  if (typeof end !== "number" || !Number.isSafeInteger(end) || end < start) {
    throw new Error("Invalid compact.fold arguments: end must be an integer >= start");
  }
  if (typeof summary !== "string" || !summary.trim()) {
    throw new Error("Invalid compact.fold arguments: summary must be a non-empty string");
  }
  const messageCount = options.messageCount ?? options.messages?.length ?? end + 1;
  if (end >= messageCount) {
    throw new Error(`Invalid compact.fold range: end (${end}) exceeds message count (${messageCount})`);
  }
  const pairingSafe = options.messages ? !rangeBreaksToolPairing(options.messages, start, end) : true;
  if (!pairingSafe) {
    throw new Error(`Invalid compact.fold range: [${start}, ${end}] splits a toolCall from its toolResult`);
  }
  const activeOverlap = existing.find((fold) => fold.active && start <= fold.end && end >= fold.start);
  if (activeOverlap) {
    throw new Error(`Invalid compact.fold range: [${start}, ${end}] overlaps active fold ${activeOverlap.id} ([${activeOverlap.start}, ${activeOverlap.end}])`);
  }
  const assignedNum = prevMaxId + 1;
  const accepted = acceptCompactionFoldRange(
    {
      start,
      end,
      messageCount,
      prevMaxId,
      nextId: assignedNum,
      ownerOk: true,
      pairingSafe,
    },
    existing.map((fold) => ({ start: fold.start, end: fold.end, active: fold.active })),
  );
  if (!accepted) {
    throw new Error(`Invalid compact.fold range rejected by proof kernel: [${start}, ${end}]`);
  }
  const created: CompactionFoldRecord = {
    id: `fold-${assignedNum}`,
    start,
    end,
    summary: summary.trim(),
    createdAt: Date.now(),
    active: true,
    ...(options.owner ? { owner: options.owner } : {}),
  };
  return {
    mutated: true,
    folds: [...existing.map((fold) => ({ ...fold })), created],
    fold: created,
    nextId: assignedNum + 1,
  };
};
