import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tokenizeLexical } from "./tokenize.js";

export type MemoryObservationKind = "correction" | "preference" | "fact" | "pattern";
export type MemoryObservationScope = "project" | "global";

export interface MemoryObservationRecord {
  id: string;
  timestamp: number;
  kind: MemoryObservationKind;
  scope: MemoryObservationScope;
  projectRoot?: string;
  content: string;
  tags?: string[];
  sourceSessionId?: string;
  supersedes?: string;
}

export const MAX_OBSERVATION_CHARS = 1024;
export const MAX_OBSERVATION_TAGS = 8;
export const MAX_OBSERVATION_TAG_CHARS = 64;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

const observationStorePath = (
  options: { agentDir: string; cwd: string },
  scope: MemoryObservationScope,
): string =>
  scope === "global"
    ? path.join(options.agentDir, "fabric", "observations.jsonl")
    : path.join(options.cwd, ".pi", "fabric", "observations.jsonl");

const isValidKind = (value: unknown): value is MemoryObservationKind =>
  value === "correction" || value === "preference" || value === "fact" || value === "pattern";

const isValidScope = (value: unknown): value is MemoryObservationScope =>
  value === "project" || value === "global";

const normalizeTags = (raw: unknown): string[] | undefined => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error("memory.observe tags must be an array of strings");
  if (raw.length > MAX_OBSERVATION_TAGS) {
    throw new Error(`memory.observe accepts at most ${MAX_OBSERVATION_TAGS} tags`);
  }
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") throw new Error("memory.observe tags must contain only strings");
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_OBSERVATION_TAG_CHARS) {
      throw new Error(`memory.observe tag exceeds ${MAX_OBSERVATION_TAG_CHARS} characters`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      tags.push(trimmed);
    }
  }
  return tags.length > 0 ? tags : undefined;
};

const parseObservationLine = (line: string): MemoryObservationRecord | undefined => {
  if (!line.trim()) return undefined;
  try {
    const parsed = JSON.parse(line) as Partial<MemoryObservationRecord>;
    if (
      typeof parsed.id !== "string" ||
      !parsed.id ||
      typeof parsed.timestamp !== "number" ||
      !Number.isFinite(parsed.timestamp) ||
      !isValidKind(parsed.kind) ||
      !isValidScope(parsed.scope) ||
      typeof parsed.content !== "string" ||
      !parsed.content.trim()
    ) {
      return undefined;
    }
    return {
      id: parsed.id,
      timestamp: parsed.timestamp,
      kind: parsed.kind,
      scope: parsed.scope,
      ...(typeof parsed.projectRoot === "string" && parsed.projectRoot ? { projectRoot: parsed.projectRoot } : {}),
      content: parsed.content,
      ...(Array.isArray(parsed.tags)
        ? { tags: parsed.tags.filter((tag): tag is string => typeof tag === "string" && tag.length > 0) }
        : {}),
      ...(typeof parsed.sourceSessionId === "string" && parsed.sourceSessionId
        ? { sourceSessionId: parsed.sourceSessionId }
        : {}),
      ...(typeof parsed.supersedes === "string" && parsed.supersedes ? { supersedes: parsed.supersedes } : {}),
    };
  } catch {
    return undefined;
  }
};

const readStoreFile = (filePath: string): MemoryObservationRecord[] => {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const records: MemoryObservationRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const parsed = parseObservationLine(line);
    if (parsed) records.push(parsed);
  }
  return records;
};

export interface AppendObservationInput {
  agentDir: string;
  cwd: string;
  kind?: MemoryObservationKind;
  scope?: MemoryObservationScope;
  content: string;
  tags?: string[];
  sourceSessionId?: string;
  supersedes?: string;
  timestamp?: number;
}

export const appendObservation = (input: AppendObservationInput): MemoryObservationRecord => {
  const kind: MemoryObservationKind = input.kind ?? "correction";
  if (!isValidKind(kind)) {
    throw new Error('memory.observe kind must be "correction", "preference", "fact", or "pattern"');
  }
  const scope: MemoryObservationScope = input.scope ?? "project";
  if (!isValidScope(scope)) {
    throw new Error('memory.observe scope must be "project" or "global"');
  }
  if (typeof input.content !== "string") {
    throw new Error("memory.observe content must be a non-empty string");
  }
  const content = input.content.trim();
  if (!content) {
    throw new Error("memory.observe content must not be empty");
  }
  if (content.length > MAX_OBSERVATION_CHARS) {
    throw new Error(`memory.observe content exceeds ${MAX_OBSERVATION_CHARS} characters`);
  }
  const tags = normalizeTags(input.tags);
  const supersedes = typeof input.supersedes === "string" && input.supersedes.trim()
    ? input.supersedes.trim()
    : undefined;
  const record: MemoryObservationRecord = {
    id: `obs_${randomUUID()}`,
    timestamp: input.timestamp ?? Date.now(),
    kind,
    scope,
    ...(scope === "project" ? { projectRoot: path.resolve(input.cwd) } : {}),
    content,
    ...(tags ? { tags } : {}),
    ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
    ...(supersedes ? { supersedes } : {}),
  };
  const filePath = observationStorePath({ agentDir: input.agentDir, cwd: input.cwd }, scope);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
  return record;
};

export const supersedeObservation = (
  input: Omit<AppendObservationInput, "supersedes"> & { targetId: string },
): MemoryObservationRecord => {
  const targetId = input.targetId.trim();
  if (!targetId) throw new Error("supersedeObservation requires a non-empty targetId");
  return appendObservation({
    ...input,
    supersedes: targetId,
  });
};

export interface ListObservationsInput {
  agentDir: string;
  cwd: string;
  scope?: MemoryObservationScope | "all";
  kind?: MemoryObservationKind;
  query?: string;
  includeSuperseded?: boolean;
  limit?: number;
}

export interface ListObservationsResult {
  total: number;
  observations: MemoryObservationRecord[];
}

export const listObservations = (input: ListObservationsInput): ListObservationsResult => {
  const scope = input.scope ?? "all";
  if (scope !== "all" && !isValidScope(scope)) {
    throw new Error('memory.observations scope must be "project", "global", or "all"');
  }
  if (input.kind !== undefined && !isValidKind(input.kind)) {
    throw new Error('memory.observations kind must be "correction", "preference", "fact", or "pattern"');
  }
  const rawRecords: MemoryObservationRecord[] = [];
  if (scope === "project" || scope === "all") {
    rawRecords.push(...readStoreFile(observationStorePath({ agentDir: input.agentDir, cwd: input.cwd }, "project")));
  }
  if (scope === "global" || scope === "all") {
    rawRecords.push(...readStoreFile(observationStorePath({ agentDir: input.agentDir, cwd: input.cwd }, "global")));
  }
  const supersededIds = new Set<string>();
  for (const record of rawRecords) {
    if (record.supersedes) supersededIds.add(record.supersedes);
  }
  const includeSuperseded = input.includeSuperseded === true;
  let filtered = rawRecords.filter((record) => {
    if (!includeSuperseded && supersededIds.has(record.id)) return false;
    if (input.kind && record.kind !== input.kind) return false;
    return true;
  });

  const query = typeof input.query === "string" ? input.query.trim() : "";
  const queryTokens = query ? [...new Set(tokenizeLexical(query))] : [];
  const lowerQuery = query.toLowerCase();

  const scoreOf = (record: MemoryObservationRecord): number => {
    if (!query) return 1;
    const haystack = `${record.content} ${(record.tags ?? []).join(" ")}`.toLowerCase();
    const tokens = new Set(tokenizeLexical(haystack));
    let hits = 0;
    for (const token of queryTokens) {
      if (tokens.has(token) || haystack.includes(token)) hits += 1;
    }
    const exactBonus = haystack.includes(lowerQuery) ? 2 : 0;
    return hits + exactBonus;
  };

  const ranked = filtered
    .map((record) => ({ record, score: scoreOf(record) }))
    .filter((entry) => entry.score > 0);

  ranked.sort((left, right) => {
    if (query && right.score !== left.score) return right.score - left.score;
    return right.record.timestamp - left.record.timestamp;
  });

  const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit >= 1
    ? Math.min(MAX_LIST_LIMIT, Math.floor(input.limit))
    : DEFAULT_LIST_LIMIT;

  return {
    total: ranked.length,
    observations: ranked.slice(0, limit).map((entry) => entry.record),
  };
};

export interface FormatObservationsInput {
  agentDir: string;
  cwd: string;
  maxItems?: number;
  maxChars?: number;
}

export const formatObservationsForPrompt = (
  input: FormatObservationsInput,
): string | undefined => {
  const maxItems = Math.max(1, Math.floor(input.maxItems ?? 8));
  const maxChars = Math.max(128, Math.floor(input.maxChars ?? 2000));
  const { observations } = listObservations({
    agentDir: input.agentDir,
    cwd: input.cwd,
    scope: "all",
    limit: maxItems,
  });
  if (observations.length === 0) return undefined;

  const header = "<fabric_observations>\n";
  const footer = "\n</fabric_observations>";
  const lines: string[] = [];
  let usedChars = header.length + footer.length;

  for (const item of observations) {
    const prefix = `- [${item.kind}/${item.scope}] `;
    const singleLineContent = item.content.replace(/\s+/g, " ").trim();
    const candidate = `${prefix}${singleLineContent}`;
    const separator = lines.length > 0 ? 1 : 0;
    if (usedChars + separator + candidate.length <= maxChars) {
      lines.push(candidate);
      usedChars += separator + candidate.length;
      continue;
    }
    if (lines.length === 0) {
      const available = maxChars - header.length - footer.length - prefix.length;
      if (available > 3) {
        lines.push(`${prefix}${singleLineContent.slice(0, available - 1)}…`);
      }
    }
    break;
  }

  if (lines.length === 0) return undefined;
  return `${header}${lines.join("\n")}${footer}`;
};
