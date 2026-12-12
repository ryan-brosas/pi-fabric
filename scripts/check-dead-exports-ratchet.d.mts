export type KnipRatchetEntry = {
  kind: "export" | "type" | "duplicate";
  file: string;
  name: string;
  line?: number;
  col?: number;
};

export type KnipRatchetComparison = {
  added: string[];
  resolved: string[];
  currentCount: number;
  baselineCount: number;
};

export function extractKnipEntries(report: unknown): {
  keys: string[];
  byKey: Map<string, KnipRatchetEntry>;
};

export function compareRatchet(
  currentKeys: string[],
  baselineKeys: string[],
): KnipRatchetComparison;

export function formatGithubAnnotation(entry: KnipRatchetEntry): string;
