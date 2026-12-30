#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { out: { type: "string" }, outdir: { type: "string", default: "dist" }, opt: { type: "string", default: "1" }, require: { type: "boolean", default: false } }, strict: true });
if (values.opt !== "1" && values.opt !== "z") throw new Error("--opt must be 1 or z");
const output = resolve(values.out ?? resolve(root, values.outdir, "wasm/fabric_core.wasm"));
const env = { ...process.env, PATH: [process.env.PATH ?? "", resolve(homedir(), ".blood/bin")].join(delimiter) };
const version = spawnSync("blood", ["--version"], { env, encoding: "utf8" });
if (version.error?.code === "ENOENT") {
  if (values.require) throw new Error("blood compiler not found");
  console.log("fabric_core.wasm skipped: blood compiler not found");
  process.exit(0);
}
if (version.error || version.status !== 0) throw new Error("blood --version failed");
const sourceDir = resolve(root, "blood/fabric_core");
const hash = createHash("sha256").update(version.stdout).update("\0").update(values.opt).update("\0");
for (const name of readdirSync(sourceDir).filter((name) => name.endsWith(".blood")).sort()) {
  hash.update(name).update("\0").update(readFileSync(join(sourceDir, name))).update("\0");
}
const cache = resolve(root, ".native-cache/fabric-core", hash.digest("hex") + ".wasm");
mkdirSync(dirname(output), { recursive: true });
mkdirSync(dirname(cache), { recursive: true });
if (!existsSync(cache) || statSync(cache).size === 0) {
  const temp = cache + "." + process.pid + ".tmp";
  try {
    const result = spawnSync("blood", ["build", "fabric_core", "--release", "--opt", values.opt, "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", temp], { cwd: sourceDir, env, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Blood build failed: " + (result.status ?? result.signal));
    if (!existsSync(temp) || !statSync(temp).isFile() || !statSync(temp).size) throw new Error("Missing or empty WASM output");
    renameSync(temp, cache);
  } finally { rmSync(temp, { force: true }); }
}
copyFileSync(cache, output);
console.log("fabric_core.wasm: " + statSync(output).size + " bytes (opt " + values.opt + ")");
