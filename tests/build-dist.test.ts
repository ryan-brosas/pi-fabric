import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildDist, declarationStep, parseBuildArgs, pruneDeclarationCache, swapIntoPlace, useDeclarationCache } from "../scripts/build-dist.mjs";

const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const packageRoot = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-build-dist-"));
  temporary.push(dir);
  fs.mkdirSync(path.join(dir, "dist"));
  fs.writeFileSync(path.join(dir, "dist", "index.js"), "old");
  fs.writeFileSync(path.join(dir, "dist", "removed.js"), "old");
  return dir;
};
const node = (source: string): string[] => [process.execPath, "-e", source];
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((name) => name.startsWith(".dist-"));

describe("build-dist", () => {
  it("keeps the previous dist/ loadable while the build runs, then replaces it", () => {
    const dir = packageRoot();
    buildDist({
      root: dir,
      steps: (outdir) => [
        node(`if (require("node:fs").readFileSync("dist/index.js", "utf8") !== "old") process.exit(3)`),
        node(`const fs = require("node:fs"); fs.mkdirSync(${JSON.stringify(outdir)}); fs.writeFileSync(${JSON.stringify(`${outdir}/index.js`)}, "new")`),
        node(`if (require("node:fs").readFileSync("dist/index.js", "utf8") !== "old") process.exit(4)`),
      ],
    });
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("new");
    expect(fs.existsSync(path.join(dir, "dist", "removed.js"))).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  });

  it("leaves the previous dist/ untouched when a step fails", () => {
    const dir = packageRoot();
    expect(() => buildDist({
      root: dir,
      steps: (outdir) => [
        node(`const fs = require("node:fs"); fs.mkdirSync(${JSON.stringify(outdir)}); fs.writeFileSync(${JSON.stringify(`${outdir}/index.js`)}, "half")`),
        node("process.exit(2)"),
      ],
    })).toThrow("dist/ was left as it was");
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("old");
    expect(fs.existsSync(path.join(dir, "dist", "removed.js"))).toBe(true);
    expect(leftovers(dir)).toEqual([]);
  });

  it("creates dist/ when there is none", () => {
    const dir = packageRoot();
    fs.rmSync(path.join(dir, "dist"), { recursive: true });
    buildDist({
      root: dir,
      steps: (outdir) => [node(`require("node:fs").mkdirSync(${JSON.stringify(outdir)}); require("node:fs").writeFileSync(${JSON.stringify(`${outdir}/index.js`)}, "new")`)],
    });
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("new");
  });

  it("removes staging directories of dead builds and keeps those of running ones", () => {
    const dir = packageRoot();
    const dead = path.join(dir, ".dist-build-2147483646");
    const running = path.join(dir, `.dist-build-${process.ppid}`);
    for (const stale of [dead, running]) fs.mkdirSync(stale);
    buildDist({ root: dir, steps: (outdir) => [node(`require("node:fs").mkdirSync(${JSON.stringify(outdir)})`)] });
    expect(fs.existsSync(dead)).toBe(false);
    expect(fs.existsSync(running)).toBe(true);
  });

  it("puts the previous dist/ back when installing the staged build keeps failing", () => {
    const dir = packageRoot();
    const stage = path.join(dir, ".dist-build-1");
    fs.mkdirSync(stage);
    const rename = (from: string, to: string): void => {
      if (from === stage) throw Object.assign(new Error("busy"), { code: "EPERM" });
      fs.renameSync(from, to);
    };
    expect(() => swapIntoPlace(dir, stage, { attempts: 3, delayMs: 1, rename })).toThrow("busy");
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("old");
    expect(leftovers(dir)).toEqual([".dist-build-1"]);
  });

  it("puts back a dist/ that a dead build retired before removing its leftovers", () => {
    const dir = packageRoot();
    const retired = path.join(dir, ".dist-old-2147483646-0");
    fs.renameSync(path.join(dir, "dist"), retired);
    expect(() => buildDist({ root: dir, steps: () => [node("process.exit(2)")] })).toThrow("dist/ was left as it was");
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("old");
    expect(leftovers(dir)).toEqual([]);
  });

  it("swaps in again when a concurrent build restored dist/ between the renames", () => {
    const dir = packageRoot();
    const stage = path.join(dir, ".dist-build-1");
    fs.mkdirSync(stage);
    fs.writeFileSync(path.join(stage, "index.js"), "new");
    let raced = false;
    const rename = (from: string, to: string): void => {
      if (!raced && from === stage) {
        raced = true;
        fs.mkdirSync(path.join(dir, "dist"));
        fs.writeFileSync(path.join(dir, "dist", "index.js"), "other");
      }
      fs.renameSync(from, to);
    };
    swapIntoPlace(dir, stage, { delayMs: 1, rename });
    expect(raced).toBe(true);
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("new");
    expect(leftovers(dir)).toEqual([]);
  });

  describe("declaration cache", () => {
    // A stand-in for tsc: writes one declaration and map per src/*.ts into the
    // --outDir (the declaration echoes the source so a stale one is visible), logs
    // its argv, and fails when src/broken.ts exists. FAKE_SLEEP delays it, FAKE_AFTER
    // is code run once emit is done (a change made while tsc runs).
    const fakeTsc = `
      const fs = require("node:fs"); const path = require("node:path");
      const argv = process.argv.slice(1);
      const out = argv[argv.indexOf("--outDir") + 1];
      fs.appendFileSync("tsc.log", argv.join(" ") + "\\n");
      if (fs.existsSync("src/broken.ts")) process.exit(2);
      if (process.env.FAKE_SLEEP) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_SLEEP));
      const info = argv.indexOf("--tsBuildInfoFile");
      if (info >= 0) {
        // Same shape as TypeScript's build info: the program files, relative to the info file.
        const names = fs.readdirSync("src").map((name) => "../src/" + name);
        if (fs.existsSync("deps/dep.d.ts")) names.push("../deps/dep.d.ts");
        if (fs.existsSync("phantom")) names.push("../nowhere/phantom.d.ts");
        fs.mkdirSync(path.dirname(argv[info + 1]), { recursive: true });
        fs.writeFileSync(argv[info + 1], JSON.stringify({ fileNames: names, version: "6.0.3" }));
      }
      for (const name of fs.readdirSync("src")) {
        const base = name.replace(/\\.ts$/, "");
        const text = fs.readFileSync(path.join("src", name), "utf8");
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, base + ".d.ts"), text === "export {};" ? text : "// " + text);
        fs.writeFileSync(path.join(out, base + ".d.ts.map"), JSON.stringify({ sources: ["../src/" + name] }));
      }
      if (process.env.FAKE_AFTER) eval(process.env.FAKE_AFTER);`;
    const argvFor = (outDir: string, infoFile: string | undefined): string[] =>
      ["--", "--outDir", outDir, ...(infoFile === undefined ? [] : ["--incremental", "--tsBuildInfoFile", infoFile])];
    const command = (outDir: string, infoFile: string | undefined): string[] => [process.execPath, "-e", fakeTsc, ...argvFor(outDir, infoFile)];
    // The same stand-in, with extra code run after it has emitted.
    const commandThen = (after: string) => (outDir: string, infoFile: string | undefined): string[] =>
      [process.execPath, "-e", `process.env.FAKE_AFTER = ${JSON.stringify(after)};${fakeTsc}`, ...argvFor(outDir, infoFile)];

    // Inputs older than the 2 s window in which an edit cannot be told from the emit.
    let tick = 0;
    const age = (file: string): void => {
      const time = Date.now() / 1000 - 3600 - (tick += 1);
      fs.utimesSync(file, time, time);
    };
    const put = (dir: string, name: string, text: string): string => {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      age(file);
      return file;
    };
    const project = (): string => {
      const dir = packageRoot();
      for (const name of ["a.ts", "b.ts"]) put(dir, `src/${name}`, "export {};");
      return dir;
    };
    const build = (dir: string, cache = true, cmd = command): void => buildDist({
      root: dir,
      steps: (outdir) => [declarationStep({ root: dir, command: cmd, cache }).bind(null, outdir)],
    });
    const log = (dir: string): string[] => fs.readFileSync(path.join(dir, "tsc.log"), "utf8").trim().split("\n");
    const names = (dir: string): string[] => fs.readdirSync(dir).sort();
    const staged = (dir: string): string[] => names(dir).filter((name) => /^\.dts-(build|old)-/.test(name));
    const DECLARATIONS = ["a.d.ts", "a.d.ts.map", "b.d.ts", "b.d.ts.map"];
    const CACHE = [...DECLARATIONS, "build.tsbuildinfo", "dts.id", "dts.inputs"].sort();

    it("emits incrementally in a private dir, ships the declarations with ../src/ map paths and publishes the cache", () => {
      const dir = project();
      build(dir);
      expect(log(dir)[0]).toMatch(/--outDir (\.dts-build-\d+) --incremental --tsBuildInfoFile \1\/build\.tsbuildinfo$/);
      expect(names(path.join(dir, "dist"))).toEqual(DECLARATIONS);
      expect(JSON.parse(fs.readFileSync(path.join(dir, "dist", "a.d.ts.map"), "utf8")).sources).toEqual(["../src/a.ts"]);
      expect(names(path.join(dir, ".dts-cache"))).toEqual(CACHE);
      expect(staged(dir)).toEqual([]);
      expect(fs.existsSync(path.join(dir, ".tsc-cache"))).toBe(false);
    });

    it("starts tsc from the cached build info while declarations are cached and from nothing when they are not", () => {
      const dir = project();
      build(dir);
      const seen: boolean[] = [];
      const spy = (outDir: string, infoFile: string | undefined): string[] => {
        seen.push(fs.existsSync(path.join(dir, infoFile ?? "none")));
        return command(outDir, infoFile);
      };
      const cache = path.join(dir, ".dts-cache");
      put(dir, "src/a.ts", "export const n = 1;");
      build(dir, true, spy); // cache populated: build info is copied for tsc to reuse
      fs.rmSync(cache, { recursive: true });
      put(dir, "src/a.ts", "export const n = 2;");
      build(dir, true, spy); // cache missing: tsc starts from nothing
      fs.rmSync(cache, { recursive: true });
      fs.mkdirSync(cache);
      fs.writeFileSync(path.join(cache, "dts.id"), "x");
      fs.writeFileSync(path.join(cache, "build.tsbuildinfo"), "stale");
      put(dir, "src/a.ts", "export const n = 3;");
      build(dir, true, spy); // build info with no declarations behind it would make tsc skip emit
      expect(seen).toEqual([true, false, false]);
      expect(fs.readFileSync(path.join(dir, "dist", "a.d.ts"), "utf8")).toBe("// export const n = 3;");
    });

    it("skips tsc when the inputs match the last successful emit, and runs it again after any change", () => {
      const dir = project();
      build(dir);
      build(dir);
      expect(log(dir)).toHaveLength(1);
      expect(names(path.join(dir, "dist"))).toEqual(DECLARATIONS);
      put(dir, "src/a.ts", "export const changed = 1;");
      build(dir);
      expect(log(dir)).toHaveLength(2);
      expect(fs.readFileSync(path.join(dir, "dist", "a.d.ts"), "utf8")).toBe("// export const changed = 1;");
      fs.rmSync(path.join(dir, ".dts-cache", "build.tsbuildinfo"));
      build(dir);
      expect(log(dir)).toHaveLength(3);
      put(dir, "tsconfig.json", "{}");
      build(dir);
      expect(log(dir)).toHaveLength(4);
    });

    it("reruns tsc when package.json changes", () => {
      const dir = project();
      put(dir, "package.json", '{"version":"1.0.0"}');
      build(dir);
      build(dir);
      expect(log(dir)).toHaveLength(1);
      put(dir, "package.json", '{"version":"1.0.1"}');
      build(dir);
      expect(log(dir)).toHaveLength(2);
    });

    it("reruns tsc when a file from the program list outside src changes", () => {
      const dir = project();
      const file = put(dir, "deps/dep.d.ts", "export declare const x: 1;");
      build(dir);
      build(dir);
      expect(log(dir)).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(path.join(dir, ".dts-cache", "build.tsbuildinfo"), "utf8")).fileNames).toContain("../deps/dep.d.ts");
      put(dir, "deps/dep.d.ts", "export declare const x: 2 | 3;");
      build(dir);
      expect(log(dir)).toHaveLength(2);
      build(dir);
      expect(log(dir)).toHaveLength(2);
      // Same size, different mtime still counts as a change.
      fs.utimesSync(file, new Date(0), new Date(1_000_000));
      build(dir);
      expect(log(dir)).toHaveLength(3);
    });

    it("reruns tsc when a src file changes without changing its size or the file list", () => {
      const dir = project();
      build(dir);
      fs.utimesSync(path.join(dir, "src", "a.ts"), new Date(0), new Date(1_000_000));
      build(dir);
      expect(log(dir)).toHaveLength(2);
    });

    it("reruns tsc when a new src file appears", () => {
      const dir = project();
      build(dir);
      put(dir, "src/c.ts", "export {};");
      build(dir);
      expect(log(dir)).toHaveLength(2);
      expect(fs.existsSync(path.join(dir, "dist", "c.d.ts"))).toBe(true);
    });

    it("never skips tsc without a readable program list", () => {
      const dir = project();
      const info = path.join(dir, ".dts-cache", "build.tsbuildinfo");
      build(dir);
      for (const text of ["not json", "{}", '{"fileNames":[]}']) {
        fs.writeFileSync(info, text);
        build(dir);
      }
      expect(log(dir)).toHaveLength(4);
    });

    it("recovers when the cache holds only empty subdirectories", () => {
      const dir = project();
      build(dir);
      const cache = path.join(dir, ".dts-cache");
      fs.rmSync(cache, { recursive: true });
      fs.mkdirSync(path.join(cache, "core", "deep"), { recursive: true });
      build(dir);
      expect(log(dir)).toHaveLength(2);
      expect(names(path.join(dir, "dist"))).toEqual(DECLARATIONS);
      expect(names(cache)).toEqual(CACHE);
    });

    it("replaces a cache that is not a directory", () => {
      const dir = project();
      fs.writeFileSync(path.join(dir, ".dts-cache"), "not a directory");
      build(dir);
      expect(names(path.join(dir, "dist"))).toEqual(DECLARATIONS);
      expect(names(path.join(dir, ".dts-cache"))).toEqual(CACHE);
      expect(staged(dir)).toEqual([]);
    });

    it("falls back to a full emit when the cache cannot be copied, on the hit path and the miss path", () => {
      const dir = project();
      build(dir);
      const dangling = path.join(dir, ".dts-cache", "dangling.d.ts");
      try {
        fs.symlinkSync(path.join(dir, "nowhere"), dangling);
      } catch {
        return; // a platform that refuses symlinks cannot make a cache that fails to copy
      }
      build(dir); // inputs match, but copying the declarations out fails
      expect(log(dir)).toHaveLength(2);
      expect(names(path.join(dir, "dist"))).toEqual(DECLARATIONS);
      expect(names(path.join(dir, ".dts-cache"))).toEqual(CACHE);
      expect(staged(dir)).toEqual([]);
      build(dir);
      expect(log(dir)).toHaveLength(2);
    });

    it("leaves the previous cache, dist/ and a usable stamp behind when tsc fails", () => {
      const dir = project();
      build(dir);
      const cache = path.join(dir, ".dts-cache");
      const before = names(cache).map((name) => fs.readFileSync(path.join(cache, name), "utf8"));
      put(dir, "src/broken.ts", "");
      expect(() => build(dir)).toThrow("dist/ was left as it was");
      expect(names(cache).map((name) => fs.readFileSync(path.join(cache, name), "utf8"))).toEqual(before);
      expect(staged(dir)).toEqual([]);
      expect(fs.readFileSync(path.join(dir, "dist", "a.d.ts"), "utf8")).toBe("export {};");
      fs.rmSync(path.join(dir, "src", "broken.ts"));
      build(dir); // the cache still describes exactly these inputs
      expect(log(dir)).toHaveLength(2);
    });

    it("leaves the previous cache untouched when the declarations cannot be copied into the stage", () => {
      const dir = project();
      build(dir);
      const cache = path.join(dir, ".dts-cache");
      const before = names(cache).map((name) => fs.readFileSync(path.join(cache, name), "utf8"));
      expect(() => declarationStep({ root: dir, command })(path.join("src", "a.ts", "nested"))).toThrow();
      expect(names(cache).map((name) => fs.readFileSync(path.join(cache, name), "utf8"))).toEqual(before);
      expect(staged(dir)).toEqual([]);
    });

    it("prunes cached declarations whose source is gone", () => {
      const dir = project();
      build(dir);
      fs.rmSync(path.join(dir, "src", "b.ts"));
      build(dir);
      expect(names(path.join(dir, ".dts-cache"))).toEqual(["a.d.ts", "a.d.ts.map", "build.tsbuildinfo", "dts.id", "dts.inputs"]);
      expect(names(path.join(dir, "dist"))).toEqual(["a.d.ts", "a.d.ts.map"]);
    });

    it("keeps only live declarations and kept files, and removes emptied directories", () => {
      const dir = project();
      const cache = path.join(dir, ".dts-cache");
      fs.mkdirSync(path.join(cache, "gone"), { recursive: true });
      fs.writeFileSync(path.join(cache, "gone", "x.d.ts"), "");
      fs.writeFileSync(path.join(cache, "a.d.ts"), "");
      fs.writeFileSync(path.join(cache, "a.d.ts.map"), "");
      fs.writeFileSync(path.join(cache, "a.txt"), "");
      fs.writeFileSync(path.join(cache, "keep.me"), "");
      pruneDeclarationCache(dir, cache, "src", ["keep.me"]);
      expect(names(cache)).toEqual(["a.d.ts", "a.d.ts.map", "keep.me"]);
    });

    it("--no-cache path never touches the cache", () => {
      const dir = project();
      build(dir, false);
      expect(log(dir)[0]).not.toContain("--incremental");
      expect(fs.existsSync(path.join(dir, ".dts-cache"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".tsc-cache"))).toBe(false);
      expect(names(path.join(dir, "dist"))).toEqual(DECLARATIONS);
    });

    it("copies only declarations out of the cache on a hit", () => {
      const dir = project();
      build(dir);
      const cache = path.join(dir, ".dts-cache");
      fs.mkdirSync(path.join(cache, "sub"));
      for (const name of ["notes.txt", "x.js", "x.d.ts.bak", "sub/y.js"]) fs.writeFileSync(path.join(cache, name), "junk");
      build(dir);
      expect(log(dir)).toHaveLength(1); // a hit: tsc did not run
      expect(names(path.join(dir, "dist"))).toEqual(DECLARATIONS);
    });

    it("does not vouch for a src file created while tsc runs", () => {
      const dir = project();
      build(dir, true, commandThen('require("node:fs").writeFileSync("src/c.ts", "export {};")'));
      expect(fs.existsSync(path.join(dir, "dist", "c.d.ts"))).toBe(false); // the emit predates it
      build(dir);
      expect(log(dir)).toHaveLength(2);
      expect(fs.existsSync(path.join(dir, "dist", "c.d.ts"))).toBe(true);
    });

    it("does not vouch for a program file that disappears while tsc runs, or one that is missing", () => {
      const dir = project();
      put(dir, "deps/dep.d.ts", "export declare const x: 1;");
      build(dir, true, commandThen('require("node:fs").rmSync("deps/dep.d.ts")'));
      build(dir);
      expect(log(dir)).toHaveLength(2);
      build(dir);
      expect(log(dir)).toHaveLength(2); // the second emit saw every file and was stamped
      const other = project();
      fs.writeFileSync(path.join(other, "phantom"), ""); // listed in the program but not on disk
      for (let run = 0; run < 3; run += 1) build(other);
      expect(log(other)).toHaveLength(3);
      expect(names(path.join(other, "dist"))).toEqual(DECLARATIONS);
    });

    it("does not vouch for an input edited within 2 s of the emit starting", () => {
      const dir = project();
      build(dir);
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const fresh = 1;"); // mtime is now
      build(dir);
      build(dir);
      expect(log(dir)).toHaveLength(3);
      expect(fs.readFileSync(path.join(dir, "dist", "a.d.ts"), "utf8")).toBe("// export const fresh = 1;");
      age(path.join(dir, "src", "a.ts"));
      build(dir);
      expect(log(dir)).toHaveLength(4);
      build(dir);
      expect(log(dir)).toHaveLength(4);
    });

    it("does not carry the stamp of an earlier emit into a cache that was not stamped", () => {
      const dir = project();
      const file = path.join(dir, "src", "a.ts");
      build(dir);
      const original = fs.statSync(file);
      fs.writeFileSync(file, "export const fresh = 1;"); // mtime is now: the next emit is not stamped
      build(dir);
      fs.writeFileSync(file, "export {};"); // back to the stamped size and mtime
      fs.utimesSync(file, original.atime, original.mtime);
      build(dir);
      expect(log(dir)).toHaveLength(3);
      expect(fs.readFileSync(path.join(dir, "dist", "a.d.ts"), "utf8")).toBe("export {};");
    });

    it("removes private build and retired cache dirs of dead builds and keeps those of running ones", () => {
      const dir = project();
      const dead = [".dts-build-2147483646", ".dts-old-2147483646", ".dts-old-2147483646-3"].map((name) => path.join(dir, name));
      const running = [`.dts-build-${process.ppid}`, `.dts-old-${process.ppid}`].map((name) => path.join(dir, name));
      for (const stale of [...dead, ...running]) {
        fs.mkdirSync(stale);
        fs.writeFileSync(path.join(stale, "x.d.ts"), "");
      }
      build(dir);
      for (const stale of dead) expect(fs.existsSync(stale)).toBe(false);
      for (const live of running) expect(fs.existsSync(live)).toBe(true);
    });

    it("lets concurrent builds from a warm cache all succeed and leaves one consistent cache", async () => {
      const dir = project();
      build(dir);
      const scripts = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-build-driver-"));
      temporary.push(scripts);
      const driver = path.join(scripts, "driver.mjs");
      fs.writeFileSync(driver, `
        import { buildDist, declarationStep } from ${JSON.stringify(new URL("../scripts/build-dist.mjs", import.meta.url).href)};
        const root = process.argv[2];
        const command = (outDir, infoFile) => [process.execPath, "-e", process.env.FAKE_TSC, "--", "--outDir", outDir, ...(infoFile === undefined ? [] : ["--incremental", "--tsBuildInfoFile", infoFile])];
        buildDist({ root, steps: (outdir) => [declarationStep({ root, command }).bind(null, outdir)] });
      `);
      put(dir, "src/a.ts", "export const edited = 1;");
      const run = (): Promise<{ code: number | null; stderr: string }> => new Promise((resolve) => {
        const child = spawn(process.execPath, [driver, dir], { cwd: dir, env: { ...process.env, FAKE_TSC: fakeTsc, FAKE_SLEEP: "1500" }, stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("close", (code) => resolve({ code, stderr }));
      });
      const results = await Promise.all([run(), run(), run()]);
      expect(results).toEqual([{ code: 0, stderr: "" }, { code: 0, stderr: "" }, { code: 0, stderr: "" }]);
      const runs = log(dir).length;
      expect(runs).toBeGreaterThanOrEqual(2); // at least one build had to emit; usually all three overlap
      expect(staged(dir)).toEqual([]);
      expect(leftovers(dir)).toEqual([]);
      const cache = path.join(dir, ".dts-cache");
      expect(names(cache)).toEqual(CACHE);
      expect(fs.readFileSync(path.join(cache, "a.d.ts"), "utf8")).toBe("// export const edited = 1;");
      expect(fs.readFileSync(path.join(dir, "dist", "a.d.ts"), "utf8")).toBe("// export const edited = 1;");
      build(dir); // the surviving cache is stamped for these inputs
      expect(log(dir)).toHaveLength(runs);
      expect(fs.readFileSync(path.join(dir, "dist", "a.d.ts"), "utf8")).toBe("// export const edited = 1;");
    }, 30_000);
  });

  it("uses the declaration cache only off CI and without --no-cache", () => {
    expect(useDeclarationCache({ "no-cache": false }, {})).toBe(true);
    expect(useDeclarationCache({ "no-cache": false }, { CI: "false" })).toBe(true);
    expect(useDeclarationCache({ "no-cache": false }, { CI: "0" })).toBe(true);
    expect(useDeclarationCache({ "no-cache": false }, { CI: "" })).toBe(true);
    expect(useDeclarationCache({ "no-cache": true }, {})).toBe(false);
    expect(useDeclarationCache({ "no-cache": false }, { CI: "true" })).toBe(false);
  });

  it("fails loudly on an unknown flag and accepts none or --no-cache", () => {
    expect(parseBuildArgs([])).toEqual({ "no-cache": false });
    expect(parseBuildArgs(["--no-cache"])).toEqual({ "no-cache": true });
    expect(() => parseBuildArgs(["--no-cahce"])).toThrow();
    expect(() => parseBuildArgs(["extra"])).toThrow();
    const root = fileURLToPath(new URL("../", import.meta.url));
    const distState = () => fs.existsSync(path.join(root, "dist")) ? fs.statSync(path.join(root, "dist")).ino : null;
    const before = distState();
    const run = spawnSync(process.execPath, [path.join(root, "scripts", "build-dist.mjs"), "--no-cahce"], { cwd: root, encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("no-cahce");
    expect(distState()).toBe(before); // nothing ran: dist/ neither created nor swapped
  });

  it("is what the package build runs, with no step that deletes dist/ first", () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const build = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts.build as string;
    expect(build).toContain("node scripts/build-dist.mjs");
    expect(build).not.toMatch(/rmSync|rm -rf|rimraf/);
  });
});
