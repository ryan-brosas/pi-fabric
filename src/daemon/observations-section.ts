import fs from "node:fs";
import path from "node:path";
import { formatObservationsForPrompt } from "../memory/observations.js";

const MAX_OBSERVATION_SECTION_CACHE = 64;

interface FileStamp {
  exists: boolean;
  mtimeMs: number;
  size: number;
}

interface CachedObservationsSection {
  stamps: FileStamp[];
  value: string | undefined;
}

const observationsSectionCache = new Map<string, CachedObservationsSection>();

const stampFile = (file: string): FileStamp => {
  if (!fs.existsSync(file)) return { exists: false, mtimeMs: 0, size: 0 };
  try {
    const st = fs.statSync(file);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0 };
  }
};

const sameStamps = (a: readonly FileStamp[], b: readonly FileStamp[]): boolean =>
  a.length === b.length &&
  a.every((s, i) => s.exists === b[i]!.exists && s.mtimeMs === b[i]!.mtimeMs && s.size === b[i]!.size);

export interface DaemonObservationsSectionInput {
  agentDir: string;
  cwd: string;
  projectRoot?: string;
  maxItems?: number;
  maxChars?: number;
}

/**
 * Prompt-ready `<fabric_observations>` block for a daemon conversation, or undefined when there is nothing to show.
 * A cheap exists+stat check gates the JSONL read, and results are reused until a store file changes.
 */
export function formatDaemonObservationsSection(input: DaemonObservationsSectionInput): string | undefined {
  const cwd = input.projectRoot || input.cwd;
  if (!cwd || !input.agentDir) return undefined;
  const stamps = [
    stampFile(path.join(input.agentDir, "fabric", "observations.jsonl")),
    stampFile(path.join(cwd, ".pi", "fabric", "observations.jsonl")),
  ];
  if (!stamps.some((s) => s.exists && s.size > 0)) return undefined;

  const maxItems = input.maxItems ?? 8;
  const maxChars = input.maxChars ?? 2000;
  const key = `${path.resolve(input.agentDir)}\0${path.resolve(cwd)}\0${maxItems}\0${maxChars}`;
  const cached = observationsSectionCache.get(key);
  if (cached && sameStamps(cached.stamps, stamps)) {
    observationsSectionCache.delete(key);
    observationsSectionCache.set(key, cached);
    return cached.value;
  }
  let value: string | undefined;
  try {
    value = formatObservationsForPrompt({ agentDir: input.agentDir, cwd, maxItems, maxChars });
  } catch {
    value = undefined;
  }
  observationsSectionCache.delete(key);
  observationsSectionCache.set(key, { stamps, value });
  while (observationsSectionCache.size > MAX_OBSERVATION_SECTION_CACHE) {
    const oldest = observationsSectionCache.keys().next().value;
    if (oldest === undefined) break;
    observationsSectionCache.delete(oldest);
  }
  return value;
}
