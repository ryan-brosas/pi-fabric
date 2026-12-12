import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLock, buildDist, declarationStep, pruneDeclarationCache, releaseLock, swapIntoPlace } from "../scripts/build-dist.mjs";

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
    // --outDir, logs its argv, and fails when src/broken.ts exists.
    const fakeTsc = `
      const fs = require("node:fs"); const path = require("node:path");
      const argv = process.argv.slice(1);
      const out = argv[argv.indexOf("--outDir") + 1];
      fs.appendFileSync("tsc.log", argv.join(" ") + "\\n");
      if (fs.existsSync("src/broken.ts")) process.exit(2);
      const info = argv.indexOf("--tsBuildInfoFile");
      if (info >= 0) { fs.mkdirSync(path.dirname(argv[info + 1]), { recursive: true }); fs.writeFileSync(argv[info + 1], "info"); }
      for (const name of fs.readdirSync("src")) {
        const base = name.replace(/\\.ts$/, "");
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, base + ".d.ts"), "export {};");
        fs.writeFileSync(path.join(out, base + ".d.ts.map"), JSON.stringify({ sources: ["../src/" + name] }));
      }`;
    const project = (): string => {
      const dir = packageRoot();
      fs.mkdirSync(path.join(dir, "src"));
      for (const name of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(dir, "src", name), "export {};");
      return dir;
    };
    const command = (outDir: string, infoFile: string | undefined): string[] =>
      [process.execPath, "-e", fakeTsc, "--", "--outDir", outDir, ...(infoFile === undefined ? [] : ["--incremental", "--tsBuildInfoFile", infoFile])];
    const build = (dir: string, cache = true): void => buildDist({
      root: dir,
      steps: (outdir) => [declarationStep({ root: dir, command, cache }).bind(null, outdir)],
    });
    const log = (dir: string): string[] => fs.readFileSync(path.join(dir, "tsc.log"), "utf8").trim().split("\n");

    it("emits into the cache incrementally and ships the cached declarations with ../src/ map paths", () => {
      const dir = project();
      build(dir);
      expect(log(dir)[0]).toContain("--outDir .dts-cache --incremental --tsBuildInfoFile .tsc-cache/build.tsbuildinfo");
      expect(fs.readdirSync(path.join(dir, "dist")).sort()).toEqual(["a.d.ts", "a.d.ts.map", "b.d.ts", "b.d.ts.map"]);
      expect(JSON.parse(fs.readFileSync(path.join(dir, "dist", "a.d.ts.map"), "utf8")).sources).toEqual(["../src/a.ts"]);
      expect(fs.existsSync(path.join(dir, ".tsc-cache", "build.tsbuildinfo"))).toBe(true);
      expect(fs.existsSync(path.join(dir, ".tsc-cache", "dts.lock"))).toBe(false);
    });

    it("keeps the build info while declarations are cached and drops it when the cache is empty", () => {
      const dir = project();
      build(dir);
      const info = path.join(dir, ".tsc-cache", "build.tsbuildinfo");
      const seen: boolean[] = [];
      const spy = (outDir: string, infoFile: string | undefined): string[] => {
        seen.push(fs.existsSync(info));
        return command(outDir, infoFile);
      };
      let edits = 0;
      const rebuild = (): void => buildDist({ root: dir, steps: (outdir) => [() => declarationStep({ root: dir, command: spy })(outdir)] });
      const edit = (): void => fs.writeFileSync(path.join(dir, "src", "a.ts"), `export const n = ${(edits += 1)};`);
      edit();
      rebuild(); // cache populated: build info is kept for tsc to reuse
      fs.rmSync(path.join(dir, ".dts-cache"), { recursive: true });
      edit();
      rebuild(); // cache missing: build info is removed so tsc re-emits everything
      fs.rmSync(path.join(dir, ".dts-cache"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".dts-cache"));
      fs.writeFileSync(info, "stale");
      edit();
      rebuild(); // cache empty
      expect(seen).toEqual([true, false, false]);
    });

    it("skips tsc when the inputs match the last successful emit, and runs it again after any change", () => {
      const dir = project();
      build(dir);
      build(dir);
      expect(log(dir)).toHaveLength(1);
      expect(fs.readdirSync(path.join(dir, "dist")).sort()).toEqual(["a.d.ts", "a.d.ts.map", "b.d.ts", "b.d.ts.map"]);
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const changed = 1;");
      build(dir);
      expect(log(dir)).toHaveLength(2);
      fs.rmSync(path.join(dir, ".tsc-cache", "build.tsbuildinfo"));
      build(dir);
      expect(log(dir)).toHaveLength(3);
      fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}");
      build(dir);
      expect(log(dir)).toHaveLength(4);
    });

    it("prunes cached declarations whose source is gone", () => {
      const dir = project();
      build(dir);
      fs.rmSync(path.join(dir, "src", "b.ts"));
      build(dir);
      expect(fs.readdirSync(path.join(dir, ".dts-cache")).sort()).toEqual(["a.d.ts", "a.d.ts.map"]);
      expect(fs.readdirSync(path.join(dir, "dist")).sort()).toEqual(["a.d.ts", "a.d.ts.map"]);
    });

    it("prunes only declaration outputs and removes emptied directories", () => {
      const dir = project();
      const cache = path.join(dir, ".dts-cache");
      fs.mkdirSync(path.join(cache, "gone"), { recursive: true });
      fs.writeFileSync(path.join(cache, "gone", "x.d.ts"), "");
      fs.writeFileSync(path.join(cache, "a.d.ts"), "");
      fs.writeFileSync(path.join(cache, "a.d.ts.map"), "");
      fs.writeFileSync(path.join(cache, "a.txt"), "");
      pruneDeclarationCache(dir, cache);
      expect(fs.readdirSync(cache).sort()).toEqual(["a.d.ts", "a.d.ts.map"]);
    });

    it("falls back to emitting straight into the stage while a live build holds the cache", () => {
      const dir = project();
      const lock = path.join(dir, ".tsc-cache", "dts.lock");
      fs.mkdirSync(path.dirname(lock));
      fs.writeFileSync(lock, String(process.ppid));
      build(dir);
      expect(log(dir)).toHaveLength(1);
      expect(log(dir)[0]).toMatch(/--outDir \.dist-build-\d+$/);
      expect(fs.readdirSync(path.join(dir, "dist")).sort()).toEqual(["a.d.ts", "a.d.ts.map", "b.d.ts", "b.d.ts.map"]);
      expect(fs.existsSync(path.join(dir, ".dts-cache"))).toBe(false);
      expect(fs.readFileSync(lock, "utf8")).toBe(String(process.ppid)); // not ours to release
    });

    it("takes over a lock left by a dead build", () => {
      const dir = project();
      const lock = path.join(dir, ".tsc-cache", "dts.lock");
      fs.mkdirSync(path.dirname(lock));
      fs.writeFileSync(lock, "2147483646");
      build(dir);
      expect(log(dir)[0]).toContain("--outDir .dts-cache");
      expect(fs.existsSync(lock)).toBe(false);
    });

    it("locks exclusively and releases only its own lock", () => {
      const dir = project();
      const lock = path.join(dir, ".tsc-cache", "dts.lock");
      expect(acquireLock(lock)).toBe(true);
      expect(acquireLock(lock)).toBe(false);
      releaseLock(lock);
      expect(fs.existsSync(lock)).toBe(false);
      fs.writeFileSync(lock, String(process.ppid));
      releaseLock(lock);
      expect(fs.existsSync(lock)).toBe(true);
    });

    it("--no-cache path never touches the cache", () => {
      const dir = project();
      build(dir, false);
      expect(log(dir)[0]).not.toContain("--incremental");
      expect(fs.existsSync(path.join(dir, ".dts-cache"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".tsc-cache"))).toBe(false);
      expect(fs.readdirSync(path.join(dir, "dist")).sort()).toEqual(["a.d.ts", "a.d.ts.map", "b.d.ts", "b.d.ts.map"]);
    });

    it("distrusts the build info after a failed emit, releases the lock, and keeps dist/", () => {
      const dir = project();
      build(dir);
      fs.writeFileSync(path.join(dir, "src", "broken.ts"), "");
      expect(() => build(dir)).toThrow("dist/ was left as it was");
      expect(fs.existsSync(path.join(dir, ".tsc-cache", "build.tsbuildinfo"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".tsc-cache", "dts.lock"))).toBe(false);
      expect(fs.readFileSync(path.join(dir, "dist", "a.d.ts"), "utf8")).toBe("export {};");
    });
  });

  it("is what the package build runs, with no step that deletes dist/ first", () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const build = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts.build as string;
    expect(build).toContain("node scripts/build-dist.mjs");
    expect(build).not.toMatch(/rmSync|rm -rf|rimraf/);
  });
});
