#!/usr/bin/env node
// Blood 0.0.26 / Clang 23 warns of O2/O3 optimizer miscompiles. We use
// release + opt 1 by default; --opt z supports separate parity comparisons.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build as bundle } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { out: { type: "string" }, opt: { type: "string", default: "1" } }, strict: true });
if (values.opt !== "1" && values.opt !== "z") throw new Error("--opt must be 1 or z");
const output = resolve(values.out ?? resolve(root, "dist/wasm/fabric_core.wasm"));
mkdirSync(dirname(output), { recursive: true });
const env = { ...process.env, PATH: [resolve(homedir(), ".blood/bin"), process.env.PATH ?? ""].join(delimiter) };
const result = spawnSync("blood", ["build", "fabric_core", "--release", "--opt", values.opt, "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", output], {
  cwd: resolve(root, "blood/fabric_core"), env, stdio: "inherit",
});
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`Blood build failed: ${result.status ?? result.signal}`);
if (!existsSync(output) || !statSync(output).isFile() || statSync(output).size === 0) throw new Error(`Missing or empty WASM output: ${output}`);
console.log(`fabric_core.wasm: ${statSync(output).size} bytes (opt ${values.opt})`);
// This Phase 1A module is not an existing Fabric entry point. Build its
// standalone lazy bridge beside the default asset; custom --out builds are
// isolated and do not modify the installed bundle.
if (output === resolve(root, "dist/wasm/fabric_core.wasm")) {
  await bundle({ entryPoints: [resolve(root, "src/core/blood-core-wasm.ts")], outfile: resolve(root, "dist/core/blood-core-wasm.js"), bundle: true, packages: "external", platform: "node", format: "esm", target: "node24", logLevel: "silent" });
}
