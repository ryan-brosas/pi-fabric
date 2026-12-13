import ts from "typescript";

const MAX_PARSED_SOURCES = 16;
const parsedSourceCache = new Map<string, ts.SourceFile>();

/**
 * Parse a wrapped TypeScript/JavaScript snippet using a small bounded LRU cache
 * so repeated read-only AST passes (zero-VM check and payload key collection)
 * over identical text avoid re-parsing. Never mutate the returned SourceFile.
 */
export const parseCachedGuestSource = (
  wrappedSource: string,
  fileName = "fabric-guest.ts",
): ts.SourceFile => {
  const cached = parsedSourceCache.get(wrappedSource);
  if (cached) {
    parsedSourceCache.delete(wrappedSource);
    parsedSourceCache.set(wrappedSource, cached);
    return cached;
  }
  const sourceFile = ts.createSourceFile(
    fileName,
    wrappedSource,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  parsedSourceCache.set(wrappedSource, sourceFile);
  while (parsedSourceCache.size > MAX_PARSED_SOURCES) {
    const oldest = parsedSourceCache.keys().next().value;
    if (oldest === undefined) break;
    parsedSourceCache.delete(oldest);
  }
  return sourceFile;
};
