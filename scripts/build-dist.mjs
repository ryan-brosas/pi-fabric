#!/usr/bin/env node
// Build dist/ without ever leaving it missing or half-written.
//
// Pi loads Fabric from dist/. The old build script deleted dist/ first and
// rebuilt it in place, so for the length of a build (about 15 seconds) a Pi
// session that started, or a running one that lazily imported a module, found
// no extension or a partial one. This script builds into a staging directory
// beside dist/, checks it there, and only then swaps it in with two renames.
// A failed build leaves the previous dist/ untouched.
//
// The staging directory sits at the package root like dist/, so relative paths
// in source maps and node_modules resolution are the same after the move.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STAGED = /^\.dist-(?:build|old)-(\d+)(?:-\d+)?$/;
// Windows reports EPERM, EBUSY or EACCES while another process briefly holds a
// directory; EEXIST and ENOTEMPTY mean a concurrent build put dist/ back first.
const RETRYABLE = new Set(["EEXIST", "ENOTEMPTY", "EPERM", "EBUSY", "EACCES"]);

// Windows can refuse to delete a file another process holds open, such as a Pi
// session reading the retired dist/. The next build removes what is left.
const remove = (path) => {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 5 });
  } catch {}
};

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/**
 * Remove staging and retired directories left by builds that are no longer
 * running. A build that stopped between its renames left no dist/ and the
 * previous one retired: that one is put back, not removed.
 */
export function removeStaleBuilds(root) {
  const dist = join(root, "dist");
  for (const name of readdirSync(root)) {
    const match = STAGED.exec(name);
    if (!match || Number(match[1]) === process.pid || alive(Number(match[1]))) continue;
    if (name.startsWith(".dist-old-") && !existsSync(dist)) {
      try {
        renameSync(join(root, name), dist);
      } catch {}
      continue;
    }
    remove(join(root, name));
  }
}

/**
 * Replace root/dist with stage. dist/ is absent only between two renames,
 * never for the length of a build, and a failure restores the previous build.
 */
export function swapIntoPlace(root, stage, { attempts = 40, delayMs = 50, rename = renameSync } = {}) {
  const dist = join(root, "dist");
  const retired = [];
  for (let attempt = 0; ; attempt += 1) {
    const old = join(root, `.dist-old-${process.pid}-${attempt}`);
    try {
      rename(dist, old);
      retired.push(old);
    } catch (error) {
      if (error.code !== "ENOENT") {
        if (attempt + 1 < attempts && RETRYABLE.has(error.code)) {
          sleep(delayMs);
          continue;
        }
        throw error;
      }
    }
    try {
      rename(stage, dist);
      break;
    } catch (error) {
      if (attempt + 1 < attempts && RETRYABLE.has(error.code)) {
        sleep(delayMs);
        continue;
      }
      // dist/ may have been retired on an earlier attempt. If putting it back
      // fails too, the next build does it (removeStaleBuilds).
      const previous = retired.pop();
      if (previous !== undefined && !existsSync(dist)) {
        try {
          rename(previous, dist);
        } catch {}
      }
      throw error;
    }
  }
  for (const old of retired) remove(old);
}

const runStep = (root, [command, ...args]) => {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Build step failed (${result.status ?? result.signal}); dist/ was left as it was: ${[command, ...args].join(" ")}`);
  }
};

/** Take an exclusive PID lock. Returns false while another live process holds it. */
export function acquireLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let holder = Number.NaN;
    let age = Number.POSITIVE_INFINITY;
    try {
      holder = Number.parseInt(readFileSync(lockPath, "utf8"), 10);
      age = Date.now() - statSync(lockPath).mtimeMs;
    } catch {
      continue; // released between the open and the read: try again
    }
    // An empty file is a holder between create and write; give it a moment.
    if (Number.isInteger(holder) ? alive(holder) : age < 10_000) return false;
    remove(lockPath);
  }
  return false;
}

export function releaseLock(lockPath) {
  try {
    if (Number.parseInt(readFileSync(lockPath, "utf8"), 10) === process.pid) remove(lockPath);
  } catch {}
}

/**
 * Delete cached declarations whose source .ts no longer exists (tsc never
 * removes outputs of deleted inputs), then empty directories.
 */
export function pruneDeclarationCache(root, cacheDir, srcDir = "src") {
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(path, relPath);
        try {
          rmdirSync(path);
        } catch {}
      } else {
        const base = relPath.replace(/\.d\.ts(?:\.map)?$/, "");
        if (base === relPath || !existsSync(join(root, srcDir, `${base}.ts`))) remove(path);
      }
    }
  };
  if (existsSync(cacheDir)) walk(cacheDir, "");
}

/**
 * Hash of everything that decides the declaration output: every source file,
 * the tsconfig chain, the lockfile and the compiler. Equal hashes mean a
 * previous emit from these inputs already succeeded.
 */
export function declarationInputs(root, extra = ["tsconfig.json", "tsconfig.build.json", "bun.lock", "node_modules/typescript/package.json"], srcDir = "src") {
  const hash = createHash("sha256");
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, entry.name);
      const relPath = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(path, relPath);
      else hash.update(relPath).update("\0").update(readFileSync(path)).update("\0");
    }
  };
  walk(join(root, srcDir), srcDir);
  for (const file of extra) {
    hash.update(file).update("\0");
    try {
      hash.update(readFileSync(join(root, file)));
    } catch {}
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Declaration emit as a build step. With cache it emits incrementally into a
 * persistent cache directory and copies that into the stage; without it, or
 * while another live build holds the cache, it emits straight into the stage
 * exactly as before. command(outDir, infoFile) returns the tsc argv.
 */
export function declarationStep({ root, command, cache = true, cacheDir = ".dts-cache", infoFile = ".tsc-cache/build.tsbuildinfo", lockFile = ".tsc-cache/dts.lock", stampFile = ".tsc-cache/dts.inputs" }) {
  return (outdir) => {
    const lockPath = resolve(root, lockFile);
    if (!cache || !acquireLock(lockPath)) {
      runStep(root, command(outdir, undefined));
      return;
    }
    try {
      const cachePath = resolve(root, cacheDir);
      const infoPath = resolve(root, infoFile);
      // A build info with no declarations behind it would make tsc skip emit.
      const stampPath = resolve(root, stampFile);
      if (!existsSync(cachePath) || readdirSync(cachePath).length === 0) remove(infoPath);
      const inputs = declarationInputs(root);
      let stamped = "";
      try {
        stamped = readFileSync(stampPath, "utf8");
      } catch {}
      remove(stampPath);
      // Identical inputs to the last successful emit: even a no-op incremental
      // tsc spends seconds loading the program, so reuse the cache as it is.
      if (stamped !== inputs || !existsSync(infoPath) || !existsSync(cachePath) || readdirSync(cachePath).length === 0) {
        try {
          runStep(root, command(cacheDir, infoFile));
        } catch (error) {
          remove(infoPath); // do not trust incremental state after a failed emit
          throw error;
        }
        pruneDeclarationCache(root, cachePath);
      }
      writeFileSync(stampPath, inputs);
      cpSync(cachePath, resolve(root, outdir), { recursive: true });
    } finally {
      releaseLock(lockPath);
    }
  };
}

/**
 * Run each build step against a fresh staging directory, then swap it in.
 * steps(outdir) returns [command, ...args] lists, or functions run in-process;
 * outdir is relative to root.
 */
export function buildDist({ root, steps, stage = join(root, `.dist-build-${process.pid}`) }) {
  removeStaleBuilds(root);
  remove(stage);
  try {
    for (const step of steps(relative(root, stage))) {
      if (typeof step === "function") step();
      else runStep(root, step);
    }
    swapIntoPlace(root, stage);
  } finally {
    remove(stage);
  }
}

// Node resolves the main module's URL through realpathSync; compare the same way
// so a checkout reached through a symlink or junction still builds.
const main = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const declarations = declarationStep({
    root,
    cache: !process.argv.includes("--no-cache"),
    command: (outDir, infoFile) => [
      process.execPath, tsc, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", outDir,
      ...(infoFile === undefined ? [] : ["--incremental", "--tsBuildInfoFile", infoFile]),
    ],
  });
  buildDist({
    root,
    steps: (outdir) => [
      () => declarations(outdir),
      [process.execPath, "scripts/build.mjs", "--outdir", outdir],
      [process.execPath, "scripts/build-native-proxy.mjs", "--outdir", outdir],
      [process.execPath, "scripts/assert-build-artifacts.mjs", "--dist", outdir],
    ],
  });
}
