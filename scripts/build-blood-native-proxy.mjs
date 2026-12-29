#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let out = path.join(root, "dist", "bin", "pi-fabric-native-blood-linux-x64");
const args = process.argv.slice(2);
if (args.length === 2 && args[0] === "--out" && args[1]) {
  out = path.resolve(args[1]);
} else if (args.length === 1 && args[0].startsWith("--out=") && args[0].length > 6) {
  out = path.resolve(args[0].slice(6));
} else if (args.length !== 0) {
  console.error("usage: node scripts/build-blood-native-proxy.mjs [--out <path>]");
  process.exit(2);
}
if (process.platform !== "linux" || process.arch !== "x64") {
  console.error("the blood-native-proxy build script currently targets Linux x64 hosts only");
  process.exit(1);
}

const env = { ...process.env, PATH: `${path.join(os.homedir(), ".blood", "bin")}${path.delimiter}${process.env.PATH ?? ""}` };
const version = spawnSync("blood", ["--version"], { encoding: "utf8", env });
if (version.error || version.status !== 0 || !/^blood 0\.0\.26(?:\s|$)/.test(version.stdout)) {
  console.error("blood 0.0.26 is required", version.error?.message ?? version.stderr.trim());
  process.exit(1);
}

// Clang 23.1.5 is known to miscompile loop vectorization at -O2/-O3.
// Use -O1 rather than silently producing an unsafe release binary.
mkdirSync(path.dirname(out), { recursive: true });
const temp = `${out}.tmp-${process.pid}`;
try {
  const result = spawnSync("blood", ["build", "native_proxy.main", "--release", "--opt", "1", "-o", temp], {
    cwd: path.join(root, "blood", "native_proxy"),
    env,
    stdio: "inherit",
  });
  if (result.error || result.status !== 0) {
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status || 1;
  } else {
    renameSync(temp, out);
    console.log(`built ${out}`);
  }
} finally {
  rmSync(temp, { force: true });
}
