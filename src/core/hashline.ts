import fs from "node:fs";

type HashlineEditOp = "replace" | "delete" | "insert_after";

export interface HashlineEdit {
  op: HashlineEditOp;
  anchor: string;
  endAnchor?: string;
  content?: string;
}

const ANCHOR_PATTERN = /^([1-9]\d*):([0-9a-f]{2})$/i;

/** Deterministic 2-char lowercase hex hash for a single line without trailing CR. */
export const lineHash = (line: string): string => {
  const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const mixed = ((hash >>> 24) ^ (hash >>> 16) ^ (hash >>> 8) ^ hash) & 0xff;
  return mixed.toString(16).padStart(2, "0");
};

const splitPreservingNewline = (text: string): {
  lines: string[];
  eol: "\r\n" | "\n";
  trailingNewline: boolean;
} => {
  if (text.length === 0) return { lines: [], eol: "\n", trailingNewline: false };
  const eol: "\r\n" | "\n" = text.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = text.endsWith("\r\n") || text.endsWith("\n");
  const stripped = trailingNewline
    ? text.slice(0, text.endsWith("\r\n") ? -2 : -1)
    : text;
  const lines = stripped.length === 0 ? [""] : stripped.split(/\r\n|\n/);
  return { lines, eol, trailingNewline };
};

/** Formats text with `<line>:<hash>|<line>` prefixes starting from `startLine`. */
export const formatHashlines = (text: string, startLine = 1): string => {
  if (text.length === 0) return "";
  const { lines, eol, trailingNewline } = splitPreservingNewline(text);
  const formatted = lines.map((line, index) => `${startLine + index}:${lineHash(line)}|${line}`);
  return formatted.join(eol) + (trailingNewline ? eol : "");
};

const parseAnchor = (raw: string): { line: number; hash: string } => {
  const match = ANCHOR_PATTERN.exec(raw.trim());
  if (!match) {
    throw new Error(`Invalid hashline anchor "${raw}": expected "<line>:<2-hex>"`);
  }
  return { line: Number(match[1]), hash: match[2]!.toLowerCase() };
};

interface ValidatedEdit {
  op: HashlineEditOp;
  startLine: number;
  endLine: number;
  replacementLines: string[];
}

/** Validates every anchor before applying non-overlapping hashline edits bottom-up. */
export const applyHashlineEdits = (
  content: string,
  edits: readonly HashlineEdit[],
): { content: string; applied: number } => {
  if (edits.length === 0) return { content, applied: 0 };
  const { lines, eol, trailingNewline } = splitPreservingNewline(content);
  const validated: ValidatedEdit[] = [];

  for (const edit of edits) {
    if (edit.op !== "replace" && edit.op !== "delete" && edit.op !== "insert_after") {
      throw new Error(`Unsupported hashline op: ${String((edit as { op?: unknown }).op)}`);
    }
    const start = parseAnchor(edit.anchor);
    if (start.line < 1 || start.line > lines.length) {
      throw new Error(`Hashline anchor line ${start.line} out of range (1..${lines.length})`);
    }
    const actualStartHash = lineHash(lines[start.line - 1]!);
    if (actualStartHash !== start.hash) {
      throw new Error(
        `Hashline mismatch at line ${start.line}: expected ${start.hash}, got ${actualStartHash}`,
      );
    }

    let endLine = start.line;
    if (edit.endAnchor !== undefined) {
      if (edit.op === "insert_after") {
        throw new Error("Hashline insert_after edit must not specify endAnchor");
      }
      const end = parseAnchor(edit.endAnchor);
      if (end.line < start.line || end.line > lines.length) {
        throw new Error(
          `Hashline endAnchor line ${end.line} out of range (${start.line}..${lines.length})`,
        );
      }
      const actualEndHash = lineHash(lines[end.line - 1]!);
      if (actualEndHash !== end.hash) {
        throw new Error(
          `Hashline mismatch at line ${end.line}: expected ${end.hash}, got ${actualEndHash}`,
        );
      }
      endLine = end.line;
    }

    let replacementLines: string[] = [];
    if (edit.op === "replace" || edit.op === "insert_after") {
      if (typeof edit.content !== "string") {
        throw new Error(`Hashline ${edit.op} edit requires string content`);
      }
      const normalized = edit.content.endsWith("\r\n")
        ? edit.content.slice(0, -2)
        : edit.content.endsWith("\n")
          ? edit.content.slice(0, -1)
          : edit.content;
      replacementLines = normalized.split(/\r\n|\n/);
    }

    validated.push({
      op: edit.op,
      startLine: start.line,
      endLine,
      replacementLines,
    });
  }

  const ascending = [...validated].sort(
    (left, right) => left.startLine - right.startLine || left.endLine - right.endLine,
  );
  for (let index = 1; index < ascending.length; index += 1) {
    const prev = ascending[index - 1]!;
    const curr = ascending[index]!;
    if (curr.startLine <= prev.endLine) {
      throw new Error(
        `Overlapping hashline edits at lines ${prev.startLine}..${prev.endLine} and ${curr.startLine}..${curr.endLine}`,
      );
    }
  }

  const nextLines = [...lines];
  const descending = [...validated].sort(
    (left, right) => right.startLine - left.startLine || right.endLine - left.endLine,
  );
  for (const edit of descending) {
    if (edit.op === "insert_after") {
      nextLines.splice(edit.startLine, 0, ...edit.replacementLines);
    } else if (edit.op === "delete") {
      nextLines.splice(edit.startLine - 1, edit.endLine - edit.startLine + 1);
    } else {
      nextLines.splice(edit.startLine - 1, edit.endLine - edit.startLine + 1, ...edit.replacementLines);
    }
  }

  const nextContent = nextLines.length === 0
    ? ""
    : nextLines.join(eol) + (trailingNewline || content.length === 0 ? eol : "");
  return { content: nextContent, applied: validated.length };
};

export const applyHashlineEditsToFile = async (
  resolvedPath: string,
  edits: readonly HashlineEdit[],
): Promise<{ applied: number }> => {
  const current = await fs.promises.readFile(resolvedPath, "utf8");
  const { content, applied } = applyHashlineEdits(current, edits);
  await fs.promises.writeFile(resolvedPath, content, "utf8");
  return { applied };
};
