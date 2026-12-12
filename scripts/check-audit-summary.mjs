#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEVERITY_ORDER = ["critical", "high", "moderate", "low"];

export function summarizeAuditReport(report) {
  const counts = { critical: 0, high: 0, moderate: 0, low: 0, other: 0 };
  const items = [];
  const seen = new Set();

  if (report && typeof report === "object") {
    for (const [pkg, advisories] of Object.entries(report)) {
      if (!Array.isArray(advisories)) continue;
      for (const adv of advisories) {
        if (!adv || typeof adv !== "object") continue;
        const severity = String(adv.severity ?? "other").toLowerCase();
        const dedupeKey = `${pkg}|${adv.url ?? adv.id ?? adv.title}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        if (severity in counts) counts[severity] += 1;
        else counts.other += 1;

        items.push({
          pkg,
          severity,
          title: String(adv.title ?? "Untitled advisory"),
          url: String(adv.url ?? ""),
          vulnerableVersions: String(adv.vulnerable_versions ?? ""),
        });
      }
    }
  }

  items.sort((a, b) => {
    const ai = SEVERITY_ORDER.indexOf(a.severity);
    const bi = SEVERITY_ORDER.indexOf(b.severity);
    const ar = ai === -1 ? 99 : ai;
    const br = bi === -1 ? 99 : bi;
    if (ar !== br) return ar - br;
    return a.pkg.localeCompare(b.pkg);
  });

  const total = counts.critical + counts.high + counts.moderate + counts.low + counts.other;
  return { counts, total, items };
}

export function renderAuditSummaryMarkdown(summary, modeLabel = "Advisory") {
  const lines = [
    `### Dependency Audit (${modeLabel})`,
    "",
    "| Severity | Count |",
    "| --- | ---: |",
    `| Critical | ${summary.counts.critical} |`,
    `| High | ${summary.counts.high} |`,
    `| Moderate | ${summary.counts.moderate} |`,
    `| Low | ${summary.counts.low} |`,
    `| **Total** | **${summary.total}** |`,
    "",
  ];

  const notable = summary.items.filter((i) => i.severity === "critical" || i.severity === "high");
  if (notable.length > 0) {
    lines.push("<details><summary>Critical and High advisories</summary>", "");
    lines.push("| Severity | Package | Range | Advisory |");
    lines.push("| --- | --- | --- | --- |");
    for (const item of notable) {
      const safeTitle = item.title.replaceAll("|", "\\|");
      const link = item.url ? `[${safeTitle}](${item.url})` : safeTitle;
      lines.push(`| \`${item.severity}\` | \`${item.pkg}\` | \`${item.vulnerableVersions}\` | ${link} |`);
    }
    lines.push("", "</details>", "");
  }

  return `${lines.join("\n")}\n`;
}

export function exceedsThreshold(counts, threshold) {
  if (!threshold) return false;
  const idx = SEVERITY_ORDER.indexOf(threshold);
  if (idx === -1) {
    throw new Error(`Invalid --fail-on severity: ${threshold} (expected one of ${SEVERITY_ORDER.join(", ")})`);
  }
  for (let i = 0; i <= idx; i++) {
    if (counts[SEVERITY_ORDER[i]] > 0) return true;
  }
  return false;
}

function parseFailOn(argv) {
  for (const arg of argv) {
    if (arg.startsWith("--fail-on=")) {
      return arg.slice("--fail-on=".length).toLowerCase();
    }
  }
  return undefined;
}

function main() {
  const failOn = parseFailOn(process.argv.slice(2));
  const res = spawnSync("bun", ["audit", "--json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (res.error) {
    console.error(`Failed to execute bun audit: ${res.error.message}`);
    process.exit(1);
  }

  const stdout = (res.stdout ?? "").trim();
  let report = {};
  if (stdout) {
    try {
      report = JSON.parse(stdout);
    } catch (err) {
      console.error(`Failed to parse bun audit JSON output: ${err instanceof Error ? err.message : String(err)}`);
      if (res.stderr) console.error(res.stderr.trim());
      process.exit(1);
    }
  } else if (res.status !== 0) {
    console.error(`bun audit exited with ${res.status} without JSON output:\n${(res.stderr ?? "").trim()}`);
    process.exit(1);
  }

  const summary = summarizeAuditReport(report);
  const modeLabel = failOn ? `Gate >= ${failOn}` : "Advisory";
  console.log(
    `bun audit (${modeLabel}): ${summary.total} advisories (critical=${summary.counts.critical}, high=${summary.counts.high}, moderate=${summary.counts.moderate}, low=${summary.counts.low})`,
  );

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderAuditSummaryMarkdown(summary, modeLabel), "utf8");
  }

  if (process.env.GITHUB_ACTIONS === "true" && (summary.counts.critical > 0 || summary.counts.high > 0)) {
    const level = failOn && exceedsThreshold(summary.counts, failOn) ? "error" : "warning";
    console.log(
      `::${level} title=Dependency Audit (${modeLabel})::${summary.total} advisories found (critical: ${summary.counts.critical}, high: ${summary.counts.high}, moderate: ${summary.counts.moderate}, low: ${summary.counts.low}). See workflow summary for details.`,
    );
  }

  if (failOn && exceedsThreshold(summary.counts, failOn)) {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
