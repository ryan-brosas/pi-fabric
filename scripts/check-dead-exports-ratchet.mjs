#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_BASELINE_PATH = resolve(root, "knip.baseline.json");

function normalizePath(filePath) {
  return String(filePath).replaceAll("\\", "/");
}

function escapeGithubValue(value) {
  return String(value)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

/**
 * Extract deterministic, line-independent keys from `knip --reporter json` output.
 * Returns both sorted unique keys and a lookup map with location metadata for diagnostics.
 */
export function extractKnipEntries(report) {
  if (!report || !Array.isArray(report.issues)) {
    throw new Error("Invalid knip JSON report: missing `issues` array");
  }

  const byKey = new Map();
  for (const issue of report.issues) {
    const file = normalizePath(issue.file ?? "");
    if (!file) continue;

    for (const item of issue.exports ?? []) {
      if (!item?.name) continue;
      const key = `export:${file}:${item.name}`;
      byKey.set(key, { kind: "export", file, name: item.name, line: item.line, col: item.col });
    }

    for (const item of issue.types ?? []) {
      if (!item?.name) continue;
      const key = `type:${file}:${item.name}`;
      byKey.set(key, { kind: "type", file, name: item.name, line: item.line, col: item.col });
    }

    for (const group of issue.duplicates ?? []) {
      if (!Array.isArray(group) || group.length === 0) continue;
      const names = group.map((item) => item?.name).filter(Boolean).sort();
      if (names.length === 0) continue;
      const first = group[0];
      const key = `duplicate:${file}:${names.join("|")}`;
      byKey.set(key, {
        kind: "duplicate",
        file,
        name: names.join(", "),
        line: first?.line,
        col: first?.col,
      });
    }
  }

  const keys = [...byKey.keys()].sort();
  return { keys, byKey };
}

export function compareRatchet(currentKeys, baselineKeys) {
  const baselineSet = new Set(baselineKeys);
  const currentSet = new Set(currentKeys);
  const added = currentKeys.filter((key) => !baselineSet.has(key));
  const resolved = baselineKeys.filter((key) => !currentSet.has(key));
  return { added, resolved, currentCount: currentKeys.length, baselineCount: baselineKeys.length };
}

export function formatGithubAnnotation(entry) {
  const loc = [`file=${entry.file}`];
  if (typeof entry.line === "number" && entry.line > 0) loc.push(`line=${entry.line}`);
  if (typeof entry.col === "number" && entry.col > 0) loc.push(`col=${entry.col}`);
  const msg = escapeGithubValue(
    `New unused ${entry.kind} \`${entry.name}\` not in knip.baseline.json. Remove the dead export or register its consumer.`,
  );
  return `::error ${loc.join(",")},title=knip dead-export ratchet::${msg}`;
}

function runKnipJson(cwd) {
  const isWin = process.platform === "win32";
  const bin = resolve(cwd, "node_modules", ".bin", isWin ? "knip.cmd" : "knip");
  const cmd = existsSync(bin) ? bin : "knip";
  const res = spawnSync(
    cmd,
    ["--no-gitignore", "--include", "exports,types,duplicates", "--reporter", "json"],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      shell: isWin,
    },
  );

  if (res.error) {
    throw new Error(`Failed to execute knip: ${res.error.message}`);
  }
  const stdout = (res.stdout ?? "").trim();
  if (!stdout) {
    throw new Error(
      `knip exited with status ${res.status} and produced no JSON output:\n${(res.stderr ?? "").trim()}`,
    );
  }
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `Failed to parse knip JSON output (status ${res.status}): ${err instanceof Error ? err.message : String(err)}\n${stdout.slice(0, 500)}`,
    );
  }
}

function main() {
  const args = new Set(process.argv.slice(2));
  const update = args.has("--update");
  const jsonOut = args.has("--json");
  const baselinePath = process.env.KNIP_BASELINE_PATH
    ? resolve(root, process.env.KNIP_BASELINE_PATH)
    : DEFAULT_BASELINE_PATH;

  const report = runKnipJson(root);
  const { keys, byKey } = extractKnipEntries(report);

  if (update) {
    if (existsSync(baselinePath)) {
      const { added } = compareRatchet(keys, JSON.parse(readFileSync(baselinePath, "utf8")).entries ?? []);
      if (added.length > 0) {
        console.error(`--update only removes resolved entries; fix these ${added.length} new dead export(s) first:`);
        for (const key of added) console.error(`  + ${key}`);
        process.exit(1);
      }
    }
    const payload = {
      version: 1,
      description:
        "Frozen knip unused exports, types, and duplicates baseline. New dead exports fail the ratchet, and `bun run lint:dead:ratchet -- --update` only removes resolved entries; adding one means editing this file by hand.",
      count: keys.length,
      entries: keys,
    };
    writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    console.log(`Updated ${normalizePath(baselinePath)} (${keys.length} entries).`);
    return;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `Missing baseline file: ${baselinePath}. Run \`bun run lint:dead:ratchet -- --update\` to create it.`,
    );
    process.exit(1);
  }

  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  if (!Array.isArray(baseline?.entries)) {
    console.error(`Invalid baseline file ${baselinePath}: missing \`entries\` array.`);
    process.exit(1);
  }

  const diff = compareRatchet(keys, baseline.entries);
  if (jsonOut) {
    console.log(JSON.stringify(diff, null, 2));
  }

  if (diff.added.length > 0) {
    console.error(
      `knip dead-export ratchet failed: ${diff.added.length} new unused export/type/duplicate(s) detected (current ${diff.currentCount}, baseline ${diff.baselineCount}).`,
    );
    for (const key of diff.added) {
      const entry = byKey.get(key);
      if (entry) {
        const loc = entry.line ? `${entry.file}:${entry.line}` : entry.file;
        console.error(`  + [${entry.kind}] ${entry.name} (${loc})`);
        if (process.env.GITHUB_ACTIONS === "true") {
          console.log(formatGithubAnnotation(entry));
        }
      } else {
        console.error(`  + ${key}`);
      }
    }
    process.exit(1);
  }

  if (diff.resolved.length > 0) {
    console.log(
      `knip dead-export ratchet passed: ${diff.currentCount} current vs ${diff.baselineCount} baseline (${diff.resolved.length} resolved! Run \`bun run lint:dead:ratchet -- --update\` to tighten).`,
    );
  } else {
    console.log(
      `knip dead-export ratchet passed: ${diff.currentCount} current (0 new dead exports/types/duplicates).`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
