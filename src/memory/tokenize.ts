export const compareLexical = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** Canonical Unicode-aware lexical tokens with no semantic classification. */
export const tokenizeLexical = (text: string): string[] =>
  [...text.normalize("NFKC").matchAll(/[\p{L}\p{N}_]+/gu)].map((match) =>
    match[0].toLowerCase(),
  );

type BatchTokenizer = { tokenizeBatchAscii(texts: readonly string[]): string[][] | undefined };
let bloodTokenizer: BatchTokenizer | undefined;
let bloodWarm: Promise<boolean> | undefined;
const bloodDisabled = (): boolean => process.env.PI_FABRIC_BLOOD_WASM === "0" || process.env.PI_FABRIC_BLOOD_WASM === "false";

/** Load the optional tokenizer only when memory is actually used. */
export function warmBloodLexicalTokenizer(): Promise<boolean> {
  if (bloodDisabled()) return Promise.resolve(false);
  return bloodWarm ??= import("../core/blood-core-wasm.js")
    .then(({ loadBloodCoreWasm }) => loadBloodCoreWasm())
    .then((core) => { bloodTokenizer = core; return true; })
    .catch(() => false);
}

/** Batch eligible ASCII documents without letting one Unicode document disable its neighbors. */
export function tokenizeLexicalBatch(texts: readonly string[]): string[][] {
  const results: string[][] = new Array(texts.length);
  if (!bloodTokenizer || bloodDisabled()) return texts.map(tokenizeLexical);
  let pending: string[] = [];
  let indices: number[] = [];
  let bytes = 0;
  const flush = (): void => {
    if (!pending.length) return;
    try {
      const tokenized = bloodTokenizer?.tokenizeBatchAscii(pending);
      if (!tokenized || tokenized.length !== pending.length) throw new Error("Invalid Blood batch");
      for (let i = 0; i < indices.length; i++) results[indices[i]!] = tokenized[i]!;
    } catch {
      bloodTokenizer = undefined;
      bloodWarm = Promise.resolve(false);
      for (let i = 0; i < indices.length; i++) results[indices[i]!] = tokenizeLexical(pending[i]!);
    }
    pending = [];
    indices = [];
    bytes = 0;
  };
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]!;
    if (!bloodTokenizer || /[^\x00-\x7f]|\x01/.test(text) || text.length > 512 * 1024) {
      results[i] = tokenizeLexical(text);
      continue;
    }
    if (pending.length >= 512 || bytes + text.length + (pending.length ? 1 : 0) > 512 * 1024) flush();
    if (!bloodTokenizer) { results[i] = tokenizeLexical(text); continue; }
    bytes += text.length + (pending.length ? 1 : 0);
    pending.push(text);
    indices.push(i);
  }
  flush();
  return results;
}

export const normalizeMemoryPhrase = (text: string): string =>
  text.normalize("NFKC").toLowerCase();

export const lexicalTermCounts = (text: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const term of tokenizeLexical(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
  return counts;
};

export type MemoryQueryMode = "literal" | "phrase" | "regex";
export type MemoryQueryMatch = "all" | "any";

export type MemoryQueryPlan =
  | { kind: "browse" }
  | { kind: "terms"; terms: string[]; match: MemoryQueryMatch }
  | { kind: "phrase"; phrase: string; terms: string[] }
  | { kind: "regex"; pattern: string };

/** Plan only the explicitly selected query mode. Literal input is never compiled as regex. */
export const planMemoryQuery = (
  query: string | undefined,
  queryMode: MemoryQueryMode = "literal",
  queryMatch: MemoryQueryMatch = "any",
): MemoryQueryPlan => {
  if (query === undefined || query.trim().length === 0) return { kind: "browse" };
  if (queryMode === "regex") return { kind: "regex", pattern: query };
  if (queryMode === "phrase") {
    return {
      kind: "phrase",
      phrase: normalizeMemoryPhrase(query.trim()),
      terms: [...new Set(tokenizeLexical(query))],
    };
  }
  return { kind: "terms", terms: [...new Set(tokenizeLexical(query))], match: queryMatch };
};
