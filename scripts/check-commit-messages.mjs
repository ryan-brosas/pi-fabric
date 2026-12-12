#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const HEADER_RE = /^(?:feat|fix|chore|docs|refactor|test|perf|ci|build|style|revert)(?:\([a-z0-9._/-]+\))?!?: .+/;
const MAX_HEADER_LENGTH = 100;

export function validateCommitHeader(header) {
  const line = header.trim();
  if (!line) return "commit header is empty";
  if (line.startsWith("Merge ") || line.startsWith("Revert \"")) return null;
  if (line.length > MAX_HEADER_LENGTH) {
    return `header exceeds ${MAX_HEADER_LENGTH} characters (${line.length})`;
  }
  if (!HEADER_RE.test(line)) {
    return "header must follow conventional commits: <type>(<scope>): <subject>";
  }
  return null;
}

const isMain = process.argv[1] ? import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href : false;
if (isMain) {
  const argv = process.argv.slice(2);
  const msgIdx = argv.indexOf("--message");
  if (msgIdx >= 0) {
    const err = validateCommitHeader(argv[msgIdx + 1] ?? "");
    if (err) {
      console.error(`commitlint: ${err}`);
      process.exit(1);
    }
    process.exit(0);
  }

  const baseIdx = argv.indexOf("--base");
  const base = baseIdx >= 0 ? (argv[baseIdx + 1] ?? "") : (process.env.PI_TEST_BASE ?? "");
  if (!base || /^0+$/.test(base)) {
    console.log("commitlint: no base range provided; skipping");
    process.exit(0);
  }

  let lines;
  try {
    const out = execFileSync("git", ["log", "--format=%h %s", `${base}..HEAD`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    lines = out.split("\n").filter(Boolean);
  } catch {
    console.log(`commitlint: base ${base} unavailable; skipping`);
    process.exit(0);
  }

  const failures = [];
  for (const row of lines) {
    const space = row.indexOf(" ");
    const sha = space >= 0 ? row.slice(0, space) : row;
    const header = space >= 0 ? row.slice(space + 1) : "";
    const err = validateCommitHeader(header);
    if (err) failures.push(`  ${sha}: ${err}\n    ${header}`);
  }

  if (failures.length > 0) {
    console.error(`commitlint failed (${failures.length} commit(s)):\n${failures.join("\n")}`);
    process.exit(1);
  }
  console.log(`commitlint passed (${lines.length} commit(s) checked)`);
}
