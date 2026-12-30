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
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Staging and retired directories of dist/ (.dist-*) and of the declaration cache (.dts-*).
const STAGED = /^\.(?:dist|dts)-(?:build|old)-(\d+)(?:-\d+)?$/;
// Windows reports EPERM, EBUSY or EACCES while another process briefly holds a
// directory; EEXIST and ENOTEMPTY mean a concurrent build put the target back first.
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
 * Remove staging and retired directories (of dist/ and of the declaration
 * cache) left by builds that are no longer running. A build that stopped between its renames left no dist/ and the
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
export function swapIntoPlace(root, stage, options) {
  replaceDirectory(root, stage, "dist", ".dist-old", options);
}

const runStep = (root, [command, ...args]) => {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Build step failed (${result.status ?? result.signal}); dist/ was left as it was: ${[command, ...args].join(" ")}`);
  }
};

/**
 * Delete every cached file except declarations whose source .ts still exists
 * (tsc never removes outputs of deleted inputs) and files named in keep directly
 * under cacheDir, then remove emptied directories.
 */
export function pruneDeclarationCache(root, cacheDir, srcDir = "src", keep = []) {
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(path, relPath);
        try {
          rmdirSync(path);
        } catch {}
      } else if (rel !== "" || !keep.includes(entry.name)) {
        const base = relPath.replace(/\.d\.ts(?:\.map)?$/, "");
        if (base === relPath || !existsSync(join(root, srcDir, `${base}.ts`))) remove(path);
      }
    }
  };
  if (existsSync(cacheDir)) walk(cacheDir, "");
}

// Files of a declaration cache. Only declarations ever reach dist/.
const DECLARATION = /\.d\.ts(?:\.map)?$/;
const INFO = "build.tsbuildinfo"; // tsc's incremental state
const STAMP = "dts.inputs"; // key of the program the cache was emitted from
const GENERATION = "dts.id"; // unique per published cache, to detect a swap during a copy
const META = [INFO, STAMP, GENERATION];
// An input whose mtime is this close to the start of tsc may have changed after
// tsc read it without its mtime moving (coarse clocks, same-tick edits).
const SETTLE_MS = 2000;

/** Copy the declarations below from into to, plus the named files directly in from. Throws on any failure. */
function copyDeclarations(from, to, extra = [], top = true) {
  let made = top;
  if (top) mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyDeclarations(join(from, entry.name), join(to, entry.name), [], false);
    else if (DECLARATION.test(entry.name) || extra.includes(entry.name)) {
      if (!made) mkdirSync(to, { recursive: true });
      made = true;
      copyFileSync(join(from, entry.name), join(to, entry.name));
    }
  }
}

const hasDeclarations = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => (entry.isDirectory() ? hasDeclarations(join(dir, entry.name)) : DECLARATION.test(entry.name)));
  } catch {
    return false;
  }
};

const readText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * Key for the exact program tsc compiled: path, size and mtime of every file in
 * the program list recorded in the build info (sources, dependency declarations,
 * lib files), size and mtime of every src .ts (a new file is not in the old
 * program), the content of package.json and the tsconfigs, and the TypeScript
 * version. It fails closed: undefined when the build info is missing, unreadable
 * or lists no files, when any listed file or src directory cannot be read, so
 * nothing is vouched for that was not seen. newest is the latest mtime among the
 * inputs, so a caller can tell whether one changed around the emit.
 */
function declarationKey(root, infoPath, { extra = ["package.json", "tsconfig.json", "tsconfig.build.json"], srcDir = "src" } = {}) {
  let names;
  try {
    names = JSON.parse(readFileSync(infoPath, "utf8")).fileNames;
  } catch {
    return undefined;
  }
  if (!Array.isArray(names) || names.length === 0 || names.some((name) => typeof name !== "string")) return undefined;
  let version;
  try {
    version = JSON.parse(readFileSync(createRequire(import.meta.url).resolve("typescript/package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
  const hash = createHash("sha256").update(`typescript ${version}\0`);
  let newest = 0;
  const base = dirname(infoPath);
  try {
    for (const name of names) {
      const path = resolve(base, name);
      const stat = statSync(path);
      newest = Math.max(newest, stat.mtimeMs);
      hash.update(path).update("\0").update(`${stat.size}:${stat.mtimeMs}`).update("\n");
    }
    const walk = (dir, rel) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const relPath = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(join(dir, entry.name), relPath);
        else if (entry.name.endsWith(".ts")) {
          const stat = statSync(join(dir, entry.name));
          newest = Math.max(newest, stat.mtimeMs);
          hash.update(relPath).update("\0").update(`${stat.size}:${stat.mtimeMs}`).update("\n");
        }
      }
    };
    walk(join(root, srcDir), srcDir);
  } catch {
    return undefined;
  }
  for (const file of extra) {
    hash.update(file).update("\0");
    try {
      const stat = statSync(join(root, file));
      newest = Math.max(newest, stat.mtimeMs);
      hash.update(readFileSync(join(root, file)));
    } catch {
      hash.update("missing"); // optional config: absent now and absent then is the same input
    }
    hash.update("\0");
  }
  return { key: hash.digest("hex"), newest };
}

/**
 * Replace root/target with source, retiring the old directory to a name only
 * this process uses. The target is absent only between two renames. A concurrent
 * build that puts the target back first makes the next attempt retire that one,
 * so the last writer wins, and a failure restores what was there.
 */
function replaceDirectory(root, source, target, retiredPrefix, { attempts = 40, delayMs = 50, rename = renameSync } = {}) {
  const path = join(root, target);
  const retired = [];
  for (let attempt = 0; ; attempt += 1) {
    const old = join(root, `${retiredPrefix}-${process.pid}-${attempt}`);
    try {
      rename(path, old);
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
      rename(source, path);
      break;
    } catch (error) {
      if (attempt + 1 < attempts && RETRYABLE.has(error.code)) {
        sleep(delayMs);
        continue;
      }
      // The target may have been retired on an earlier attempt. If putting it back
      // fails too, the next build does it (removeStaleBuilds).
      const previous = retired.pop();
      if (previous !== undefined && !existsSync(path)) {
        try {
          rename(previous, path);
        } catch {}
      }
      throw error;
    }
  }
  for (const old of retired) remove(old);
}

/**
 * Declaration emit as a build step. command(outDir, infoFile) returns the tsc
 * argv; both paths are relative to root. Without cache it emits straight into
 * the stage exactly as before.
 *
 * With cache, no build ever writes to the shared cache directory, so there is
 * nothing to lock. The cache is a directory holding the declarations, tsc's
 * build info, and a stamp, always published whole by a rename. A build whose
 * stamp matches the key of its inputs copies the declarations out. Any other
 * build copies the cache into a private directory .dts-build-<pid> beside root
 * (the same depth as the cache, so paths in the build info stay valid), lets tsc
 * update it there incrementally, stamps it only when every input is
 * provably unchanged since before tsc ran, copies the declarations into the
 * stage and swaps the private directory in as the new cache. Concurrent builds
 * each swap in a cache that is internally consistent; the last one wins.
 */
export function declarationStep({ root, command, cache = true, cacheDir = ".dts-cache" }) {
  return (outdir) => {
    if (!cache) {
      runStep(root, command(outdir, undefined));
      return;
    }
    const cachePath = resolve(root, cacheDir);
    const stagePath = resolve(root, outdir);
    const privateName = `.dts-build-${process.pid}`;
    const privatePath = join(root, privateName);
    const generation = () => readText(join(cachePath, GENERATION));

    // Copy a snapshot of the cache into dir. A build that swaps the cache in
    // mid-copy would mix two caches, so the copy counts only if the generation
    // is the same before and after (and, when given, equals expected). Returns
    // false when no snapshot was taken.
    const snapshot = (dir, extra, expected) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = expected ?? generation();
        if (before === undefined) return false;
        remove(dir);
        try {
          copyDeclarations(cachePath, dir, extra);
        } catch {
          continue;
        }
        if (generation() === before) return true;
      }
      remove(dir);
      return false;
    };

    // The same program as the cache was emitted from: even a no-op incremental
    // tsc spends seconds loading the program, so only copy the declarations out.
    const seen = generation();
    const stamped = readText(join(cachePath, STAMP));
    if (seen !== undefined && stamped !== undefined) {
      const current = declarationKey(root, join(cachePath, INFO));
      if (current !== undefined && current.key === stamped && snapshot(stagePath, [], seen)) return;
      remove(stagePath);
    }

    try {
      // Start from the cache when there is a consistent copy of one, else empty (a full emit).
      if (!snapshot(privatePath, META)) mkdirSync(privatePath, { recursive: true });
      const infoPath = join(privatePath, INFO);
      remove(join(privatePath, STAMP));
      remove(join(privatePath, GENERATION));
      // A build info with no declarations behind it would make tsc skip emit.
      if (!hasDeclarations(privatePath)) remove(infoPath);
      const started = Date.now();
      runStep(root, command(privateName, `${privateName}/${INFO}`));
      pruneDeclarationCache(root, privatePath, "src", META);
      // Vouch for the emit only if no input can have changed while tsc read it.
      const key = declarationKey(root, infoPath);
      if (key !== undefined && key.newest < started - SETTLE_MS) writeFileSync(join(privatePath, STAMP), key.key);
      writeFileSync(join(privatePath, GENERATION), `${process.pid}-${randomUUID()}`);
      copyDeclarations(privatePath, stagePath);
      try {
        replaceDirectory(root, privatePath, cacheDir, ".dts-old");
      } catch (error) {
        // The cache is an optimization: the next build starts from what is there.
        console.warn(`build-dist: could not update ${cacheDir}: ${error.message}`);
      }
    } catch (error) {
      remove(stagePath);
      throw error;
    } finally {
      remove(privatePath);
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

/**
 * CI runners start with no cache, so the cache only adds a copy and a swap
 * there. CI builds, the publish workflow among them, keep the direct emit, and
 * --no-cache forces it anywhere else.
 */
export function useDeclarationCache(options, env = process.env) {
  const ci = env.CI !== undefined && env.CI !== "" && env.CI !== "false" && env.CI !== "0";
  return !options["no-cache"] && !ci;
}

/** Parse the command line; an unknown flag or argument throws. */
export function parseBuildArgs(args) {
  return parseArgs({ args, options: { "no-cache": { type: "boolean", default: false } }, strict: true, allowPositionals: false }).values;
}

// Node resolves the main module's URL through realpathSync; compare the same way
// so a checkout reached through a symlink or junction still builds.
const main = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (main) {
  let options;
  try {
    options = parseBuildArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`build-dist: ${error.message}\nusage: node scripts/build-dist.mjs [--no-cache]`);
    process.exit(2);
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const declarations = declarationStep({
    root,
    cache: useDeclarationCache(options),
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
      [process.execPath, "scripts/build-blood-core.mjs", "--outdir", outdir],
      [process.execPath, "scripts/assert-build-artifacts.mjs", "--dist", outdir],
    ],
  });
}
