/** Lazy reversible range-folding helpers for conversation context entries. */

export const COMPACTION_FOLD_ENTRY_TYPE = "pi-fabric-context-fold";

export interface CompactionFoldRecord {
  id: string;
  start: number;
  end: number;
  summary: string;
  createdAt: number;
  active: boolean;
}

interface CompactionFoldEntryData {
  version: 1;
  folds: CompactionFoldRecord[];
}

export interface CompactionFoldMutateArgs {
  start?: unknown;
  end?: unknown;
  summary?: unknown;
  restore?: unknown;
  clear?: unknown;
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
  typeof value.active === "boolean";

/** Reads the latest fold ledger persisted on the current session branch. */
export const readCompactionFolds = (entries: readonly unknown[]): CompactionFoldRecord[] => {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    if (entry.type !== "custom" || entry.customType !== COMPACTION_FOLD_ENTRY_TYPE) continue;
    const data = entry.data;
    if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.folds)) continue;
    return data.folds.filter(isValidFoldRecord).map((fold) => ({ ...fold }));
  }
  return [];
};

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
}

/** Validates and applies one list/create/restore/clear fold transition. */
export const mutateCompactionFolds = (
  existing: readonly CompactionFoldRecord[],
  args: CompactionFoldMutateArgs,
): CompactionFoldMutationResult => {
  const hasCreate = args.start !== undefined || args.end !== undefined || args.summary !== undefined;
  const hasRestore = args.restore !== undefined;
  const hasClear = args.clear !== undefined;
  if (!hasCreate && !hasRestore && !hasClear) {
    return { mutated: false, folds: existing.map((fold) => ({ ...fold })) };
  }
  if ([hasCreate, hasRestore, hasClear].filter(Boolean).length > 1) {
    throw new Error("Invalid compact.fold arguments: specify only one of create (start/end/summary), restore, or clear");
  }
  if (hasClear) {
    if (args.clear !== true) {
      throw new Error("Invalid compact.fold arguments: clear must be true");
    }
    const cleared = existing.filter((fold) => fold.active).length;
    return { mutated: existing.length > 0, folds: [], cleared };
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
    if (!target.active) {
      return { mutated: false, folds: existing.map((fold) => ({ ...fold })), restored: { ...target } };
    }
    const restored: CompactionFoldRecord = { ...target, active: false };
    const folds = existing.map((fold, index) => (index === matchIndex ? restored : { ...fold }));
    return { mutated: true, folds, restored };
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
  const activeOverlap = existing.find((fold) => fold.active && start <= fold.end && end >= fold.start);
  if (activeOverlap) {
    throw new Error(`Invalid compact.fold range: [${start}, ${end}] overlaps active fold ${activeOverlap.id} ([${activeOverlap.start}, ${activeOverlap.end}])`);
  }
  let suffix = existing.length + 1;
  const usedIds = new Set(existing.map((fold) => fold.id));
  while (usedIds.has(`fold-${suffix}`)) suffix += 1;
  const created: CompactionFoldRecord = {
    id: `fold-${suffix}`,
    start,
    end,
    summary: summary.trim(),
    createdAt: Date.now(),
    active: true,
  };
  return {
    mutated: true,
    folds: [...existing.map((fold) => ({ ...fold })), created],
    fold: created,
  };
};
