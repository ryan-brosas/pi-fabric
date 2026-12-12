#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nativeDir = resolve(root, "native");

export const STRICT_CFLAGS = [
  "-std=c11",
  "-Os",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-Wpedantic",
  "-Wconversion",
  "-Wshadow",
  "-Wformat=2",
  "-fstack-protector-strong",
  "-fsyntax-only",
];

function resolveExecutable(name) {
  const pathEnv = process.env.PATH || "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Ignore missing or unreadable PATH entries.
      }
    }
  }
  return undefined;
}

function compilerVersion(binPath) {
  const res = spawnSync(binPath, ["--version"], { encoding: "utf8" });
  if (res.error || res.status !== 0) return undefined;
  return (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "ok";
}

export function parseCompilerDiagnostics(output, cwd = root) {
  const diagnostics = [];
  const lineRe = /^([^:\s][^:]*):(\d+):(?:(\d+):)?\s+(error|warning|fatal error):\s+(.+)$/;
  for (const rawLine of String(output).split(/\r?\n/)) {
    const match = lineRe.exec(rawLine.trim());
    if (!match) continue;
    const [, rawFile, lineStr, colStr, severity, message] = match;
    const absPath = resolve(cwd, rawFile);
    const relFile = relative(cwd, absPath).replaceAll("\\", "/");
    diagnostics.push({
      file: relFile.startsWith("..") ? rawFile.replaceAll("\\", "/") : relFile,
      line: Number(lineStr),
      col: colStr ? Number(colStr) : undefined,
      severity: severity === "warning" ? "warning" : "error",
      message,
    });
  }
  return diagnostics;
}

function emitGithubAnnotations(compilerName, diagnostics) {
  for (const diag of diagnostics) {
    const loc = [`file=${diag.file}`, `line=${diag.line}`];
    if (diag.col) loc.push(`col=${diag.col}`);
    const msg = diag.message
      .replaceAll("%", "%25")
      .replaceAll("\r", "%0D")
      .replaceAll("\n", "%0A");
    console.log(`::${diag.severity} ${loc.join(",")},title=native C (${compilerName})::${msg}`);
  }
}

function discoverCompilers() {
  const preferred = ["gcc", "clang"];
  const found = [];
  const seenVersions = new Set();

  for (const name of preferred) {
    const bin = resolveExecutable(name);
    if (!bin) continue;
    const version = compilerVersion(bin);
    if (!version || seenVersions.has(version)) continue;
    seenVersions.add(version);
    found.push({ name, bin, version });
  }

  if (found.length === 0) {
    const cc = resolveExecutable("cc");
    const version = cc ? compilerVersion(cc) : undefined;
    if (cc && version) {
      found.push({ name: "cc", bin: cc, version });
    }
  }
  return found;
}

function main() {
  const sources = readdirSync(nativeDir)
    .filter((entry) => entry.endsWith(".c"))
    .sort()
    .map((entry) => join(nativeDir, entry));

  if (sources.length === 0) {
    console.error(`No C source files found under ${nativeDir}`);
    process.exit(1);
  }

  const compilers = discoverCompilers();
  if (compilers.length === 0) {
    console.error("No C compiler (gcc, clang, or cc) found on PATH.");
    process.exit(1);
  }

  let failed = false;
  for (const compiler of compilers) {
    const res = spawnSync(compiler.bin, [...STRICT_CFLAGS, ...sources], {
      cwd: root,
      encoding: "utf8",
    });
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
    if (res.error || res.status !== 0) {
      failed = true;
      console.error(`[FAIL] ${compiler.name} (${compiler.version}):`);
      if (res.error) console.error(res.error.message);
      if (combined) console.error(combined);
      if (process.env.GITHUB_ACTIONS === "true" && combined) {
        emitGithubAnnotations(compiler.name, parseCompilerDiagnostics(combined, root));
      }
    } else {
      const names = sources.map((s) => relative(root, s).replaceAll("\\", "/")).join(", ");
      console.log(`[OK] ${compiler.name} (${compiler.version}): ${names}`);
    }
  }

  if (failed) {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
