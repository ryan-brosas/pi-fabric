import fs from "node:fs";

const DEFAULT_READ_TAIL_MAX_BYTES = 256 * 1024;
const MAX_READ_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * Rotate a daemon log file to `${logPath}.1` once its size reaches `maxBytes`.
 * Uses copy-and-truncate when `inPlace` is true so open stdio file descriptors
 * in a running daemon keep writing to the original inode.
 */
export function rotateLogFileIfNeeded(
  logPath: string,
  maxBytes: number,
  options: { inPlace?: boolean } = {},
): boolean {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return false;
  let size: number;
  try {
    size = fs.statSync(logPath).size;
  } catch {
    return false;
  }
  if (size < maxBytes) return false;

  const backupPath = `${logPath}.1`;
  if (options.inPlace === true) {
    try {
      fs.copyFileSync(logPath, backupPath);
      fs.truncateSync(logPath, 0);
      return true;
    } catch {
      return false;
    }
  }

  try {
    fs.renameSync(logPath, backupPath);
    return true;
  } catch {
    try {
      fs.copyFileSync(logPath, backupPath);
      fs.truncateSync(logPath, 0);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Read up to the last `maxLines` lines from the tail of `logPath` within a
 * bounded byte window so multi-megabyte logs never load into memory whole.
 */
export function readLogTail(
  logPath: string,
  maxLines: number,
  maxBytes = DEFAULT_READ_TAIL_MAX_BYTES,
): string {
  const safeMaxLines = Number.isFinite(maxLines) ? Math.max(1, Math.trunc(maxLines)) : 50;
  const clampedMaxBytes = Number.isFinite(maxBytes)
    ? Math.max(1, Math.min(MAX_READ_TAIL_BYTES, Math.trunc(maxBytes)))
    : DEFAULT_READ_TAIL_MAX_BYTES;

  let fd: number | undefined;
  try {
    fd = fs.openSync(logPath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return "";
    const offset = Math.max(0, size - clampedMaxBytes);
    const toRead = size - offset;
    const buffer = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const read = fs.readSync(fd, buffer, totalRead, toRead - totalRead, offset + totalRead);
      if (read <= 0) break;
      totalRead += read;
    }
    if (totalRead <= 0) return "";
    let text = buffer.toString("utf8", 0, totalRead);
    if (offset > 0) {
      // Discard the partial leading line when reading mid-file, unless all bytes belong to one line.
      const trimmedEnd = text.endsWith("\n") ? text.slice(0, -1) : text;
      const firstNewline = trimmedEnd.indexOf("\n");
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    if (!text) return "";
    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    if (lines.length === 0) return "";
    return lines.slice(-safeMaxLines).join("\n");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure on tail read cleanup.
      }
    }
  }
}
