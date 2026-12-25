#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function checkNativeRust(run = spawnSync) {
  for (const command of ["check", "test"]) {
    const args = [command, "--locked", "--all-targets", "--manifest-path", "native/Cargo.toml"];
    console.log(`cargo ${args.join(" ")}`);
    const result = run("cargo", args, {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, RUSTFLAGS: `${process.env.RUSTFLAGS ?? ""} -Dwarnings`.trim() },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`cargo ${command} failed (${result.signal ?? result.status})`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    checkNativeRust();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
