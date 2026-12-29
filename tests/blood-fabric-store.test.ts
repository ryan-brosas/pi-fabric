import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  encodeOwnerIdentityLine,
  formatShortLockOwner,
  lockOwnerLiveness,
  lockOwnerProvablyDead,
  releaseShortLock,
  tryAcquireShortLock,
} from "../src/core/atomic-write.js";
import { applyDecisionDeadline, DecisionStore } from "../src/decisions/store.js";
import { DaemonIndexDb } from "../src/daemon/index-db.js";
import { MeshStore } from "../src/mesh/store.js";
import { storageTransition } from "../src/verified/generated/storage.js";

const REVISION_MAX = Number.MAX_SAFE_INTEGER;
const PLANS = ["Conflict", "Exhausted", "Unchanged", "PutNext", "DeleteNext"] as const;
const BLOOD_DIR = path.resolve(import.meta.dirname, "..", "blood");

let storeBin = "";
let buildDir = "";
const cleanupDirs: string[] = [];

const requireBlood = process.env.PI_FABRIC_REQUIRE_BLOOD_TESTS === "1";

function hasExecutable(bin: string): boolean {
  try { fs.accessSync(bin, fs.constants.X_OK); return fs.statSync(bin).isFile(); }
  catch { return false; }
}

function resolveBloodBinary(): string {
  for (const candidate of [process.env.BLOOD_BIN, path.join(os.homedir(), ".blood/bin/blood")]) {
    if (candidate && hasExecutable(candidate)) return candidate;
  }
  return "blood";
}

function hasBloodToolchain(): boolean {
  if (process.platform === "win32") return false;
  const bin = resolveBloodBinary();
  return bin !== "blood" ? hasExecutable(bin) : spawnSync("blood", ["--version"], { stdio: "ignore" }).status === 0;
}

const explicitBin = Boolean(process.env.BLOOD_STORE_TEST_BIN);
const canRun = process.platform !== "win32" && (explicitBin || hasBloodToolchain());

function tempDir(prefix = "pf-blood-store-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function runStore(args: string[], input?: string, timeout = 20_000): string {
  return execFileSync(storeBin, args, {
    encoding: "utf8",
    ...(input !== undefined ? { input } : {}),
    maxBuffer: 16 * 1024 * 1024,
    timeout,
  });
}

describe.skipIf(!requireBlood && !explicitBin && !canRun)("blood/fabric_store live differential and bidirectional store interop", () => {
  beforeAll(() => {
    expect(process.platform).not.toBe("win32");
    if (process.env.BLOOD_STORE_TEST_BIN) {
      storeBin = process.env.BLOOD_STORE_TEST_BIN;
    } else {
      buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-blood-store-bin-"));
      storeBin = path.join(buildDir, "fabric_store");
      const bloodBin = resolveBloodBinary();
      execFileSync(bloodBin, ["build", "fabric_store", "--release", "--opt", "1", "-o", storeBin], {
        cwd: BLOOD_DIR,
        timeout: 60_000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    fs.accessSync(storeBin, fs.constants.X_OK);
  }, 60_000);

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0).reverse()) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (buildDir) {
      fs.rmSync(buildDir, { recursive: true, force: true });
    }
  });

  it("matches compiled gdp-wired storageTransition bit-for-bit across 1,012 boundary and seeded cases", () => {
    interface CaseInput {
      key: number;
      any: number;
      expected: number;
      put: number;
      value: number;
      identity: number;
      present: number;
      version: number;
      highWater: number;
    }

    const cases: CaseInput[] = [];
    const revs = [0, 1, 2, REVISION_MAX - 1, REVISION_MAX];
    const validPairs: Array<[number, number]> = [];
    for (const version of revs) {
      for (const highWater of revs) {
        if (version <= highWater) validPairs.push([version, highWater]);
      }
    }

    let caseId = 1;
    // 512 systematic boundary cases across flags, revision boundaries, and expected match/mismatch.
    for (const any of [0, 1]) {
      for (const put of [0, 1]) {
        for (const present of [0, 1]) {
          for (const [version, highWater] of validPairs) {
            const expectedChoices = [
              version,
              version > 0 ? version - 1 : 1,
              highWater,
              REVISION_MAX,
              0,
            ];
            for (const expected of expectedChoices) {
              if (cases.length >= 512) break;
              cases.push({
                key: caseId,
                any,
                expected,
                put,
                value: 1000 + caseId,
                identity: 2000 + caseId,
                present,
                version,
                highWater,
              });
              caseId += 1;
            }
            if (cases.length >= 512) break;
          }
          if (cases.length >= 512) break;
        }
        if (cases.length >= 512) break;
      }
      if (cases.length >= 512) break;
    }
    expect(cases.length).toBe(512);

    // 500 deterministic seeded PRNG cases covering full safe-integer range.
    let rng = 0x9e3779b97f4a7c15n;
    const nextBig = (): bigint => {
      rng ^= rng << 13n;
      rng &= (1n << 64n) - 1n;
      rng ^= rng >> 7n;
      rng ^= rng << 17n;
      rng &= (1n << 64n) - 1n;
      return rng;
    };
    const nextSafe = (): number => Number(nextBig() & BigInt(REVISION_MAX));

    for (let i = 0; i < 500; i += 1) {
      const a = nextSafe();
      const b = nextSafe();
      const version = Math.min(a, b);
      const highWater = Math.max(a, b);
      const any = Number(nextBig() & 1n);
      const put = Number(nextBig() & 1n);
      const present = Number(nextBig() & 1n);
      const expectedMode = Number(nextBig() % 4n);
      const expected =
        expectedMode === 0
          ? version
          : expectedMode === 1
            ? highWater
            : expectedMode === 2
              ? 0
              : nextSafe();
      cases.push({
        key: 1 + (nextSafe() % 100_000),
        any,
        expected,
        put,
        value: 1 + (nextSafe() % 100_000),
        identity: 1 + (nextSafe() % 100_000),
        present,
        version,
        highWater,
      });
    }
    expect(cases.length).toBe(1012);

    const stdin =
      cases
        .map((c) =>
          [
            c.key,
            c.any,
            c.expected,
            c.put,
            c.value,
            c.identity,
            c.present,
            c.version,
            c.highWater,
          ].join("\t"),
        )
        .join("\n") + "\n";

    const stdout = runStore(["transition"], stdin).trimEnd();
    const lines = stdout.length === 0 ? [] : stdout.split("\n");
    expect(lines.length).toBe(cases.length);

    let discrepancies = 0;
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const expectedOut = storageTransition.step({}, storageTransition.init({}), c).scalars;
      const expectedLine = [
        PLANS[expectedOut["out.plan"]!],
        expectedOut["out.key"],
        expectedOut["out.value"],
        expectedOut["out.identity"],
        expectedOut["out.version"],
        expectedOut["out.highWater"],
      ].join("\t");
      if (lines[i] !== expectedLine) {
        discrepancies += 1;
        expect(lines[i], `mismatch on case ${i}: ${JSON.stringify(c)}`).toBe(expectedLine);
      }
    }
    expect(discrepancies).toBe(0);
  });

  it("interoperates bidirectionally on disk with TypeScript MeshStore across put, CAS, conflict, delete, and monotonic highWater", async () => {
    const root = tempDir("pf-blood-mesh-");
    const statePath = path.join(root, "state.json");

    const put1 = JSON.parse(
      runStore(["mesh", statePath, "put", "alpha", "any", '{"x":1}', "blood-actor", "1700000000000"]),
    );
    expect(put1).toEqual({ ok: true, plan: "PutNext", version: 1, highWater: 1 });

    const tsStore = new MeshStore(root, 65_536, 100);
    const tsRead1 = tsStore.get("alpha");
    expect(tsRead1).toEqual({
      key: "alpha",
      value: { x: 1 },
      version: 1,
      updatedAt: 1700000000000,
      updatedBy: { id: "blood-actor", name: "blood-actor", kind: "agent" },
    });

    const tsPut2 = await tsStore.put({
      key: "alpha",
      value: { x: 2 },
      ifVersion: 1,
      identity: { id: "ts-actor", name: "ts-actor", kind: "agent" },
    });
    expect(tsPut2.version).toBe(2);

    const bloodRead2 = JSON.parse(runStore(["mesh", statePath, "get", "alpha"]));
    expect(bloodRead2.key).toBe("alpha");
    expect(bloodRead2.value).toEqual({ x: 2 });
    expect(bloodRead2.version).toBe(2);
    expect(bloodRead2.updatedBy).toEqual({ id: "ts-actor", name: "ts-actor", kind: "agent" });

    const stalePut = JSON.parse(
      runStore(["mesh", statePath, "put", "alpha", "1", '{"x":99}', "blood-actor", "1700000002000"]),
    );
    expect(stalePut).toEqual({ ok: false, plan: "Conflict", version: 0, highWater: 0 });

    const put3 = JSON.parse(
      runStore(["mesh", statePath, "put", "alpha", "2", '{"x":3}', "blood-actor", "1700000003000"]),
    );
    expect(put3).toEqual({ ok: true, plan: "PutNext", version: 3, highWater: 3 });

    const del4 = JSON.parse(runStore(["mesh", statePath, "delete", "alpha", "3"]));
    expect(del4).toEqual({ ok: true, plan: "DeleteNext", version: 4, highWater: 4 });

    expect(tsStore.get("alpha")).toBeUndefined();

    const tsPut5 = await tsStore.put({
      key: "alpha",
      value: { x: 5 },
      identity: { id: "ts-actor", name: "ts-actor", kind: "agent" },
    });
    expect(tsPut5.version).toBe(5);
  });

  it("enforces a configured 4096-byte snapshot ceiling at the exact UTF-8 boundary without poisoning TS reads or writes", async () => {
    const root = tempDir("pf-blood-byte-limit-");
    const statePath = path.join(root, "state.json");
    const meshArgs = ["mesh", statePath, "--max-state-bytes", "4096"];
    const putArgs = (value: string): string[] => ["put", "boundary", "any", JSON.stringify(value), "a", "1"];
    expect(JSON.parse(runStore([...meshArgs, ...putArgs("")])).ok).toBe(true);
    const overhead = fs.statSync(statePath).size;
    const valueBytes = 4096 - overhead;
    const value = "é".repeat(Math.floor(valueBytes / 2)) + "x".repeat(valueBytes % 2);
    expect(JSON.parse(runStore([...meshArgs, ...putArgs(value)]))).toEqual({ ok: true, plan: "PutNext", version: 2, highWater: 2 });
    const before = fs.readFileSync(statePath);
    expect(before.byteLength).toBe(4096);
    const mesh = new MeshStore(root, 1024, 100, { maxStateBytes: 4096 });
    expect(mesh.get("boundary")?.value).toBe(value);
    expect(JSON.parse(runStore([...meshArgs, ...putArgs(`${value}x`)]))).toEqual({ ok: false, plan: "StateTooLarge", version: 0, highWater: 0 });
    expect(fs.readFileSync(statePath).equals(before)).toBe(true);
    expect(mesh.get("boundary")?.value).toBe(value);
    // The same on-disk snapshot is too big for a smaller configured reader/mutator.
    for (const command of [["get", "boundary"], putArgs("small"), ["delete", "boundary", "any"]]) {
      const result = spawnSync(storeBin, ["mesh", statePath, "--max-state-bytes", "4095", ...command], { encoding: "utf8", timeout: 20_000 });
      expect(result.status).toBe(1);
      expect(fs.readFileSync(statePath).equals(before)).toBe(true);
    }
    const updated = await mesh.put({ key: "boundary", value: "TS still works", identity: { id: "ts", name: "TS", kind: "agent" } });
    expect(updated.version).toBe(3);
    expect(mesh.get("boundary")?.value).toBe("TS still works");
    expect(fs.statSync(statePath).size).toBeLessThanOrEqual(4096);
  });

  it("rejects Blood growth past the default 33554432-byte ceiling and leaves a near-full mesh usable by default TS", async () => {
    const root = tempDir("pf-blood-default-byte-limit-");
    const statePath = path.join(root, "state.json");
    const maxBytes = 33_554_432;
    const targetBytes = maxBytes - 40_000;
    const identity = { id: "a", name: "a", kind: "agent" as const };
    const entries: Record<string, { key: string; value: string; version: number; updatedAt: number; updatedBy: typeof identity }> = {};
    const versions: Record<string, number> = {};
    const keys = Array.from({ length: 560 }, (_, index) => `seed/${index}`);
    for (const [index, key] of keys.entries()) {
      entries[key] = { key, value: "", version: index + 1, updatedAt: 1, updatedBy: identity };
      versions[key] = index + 1;
    }
    const snapshot = { format: 1, revisionFormat: 2, entries, versions, tombstoneOrder: [], highWater: keys.length };
    const emptyBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    const perValue = Math.floor((targetBytes - emptyBytes) / keys.length);
    for (const key of keys) entries[key]!.value = "x".repeat(perValue);
    entries[keys[0]!]!.value += "x".repeat(targetBytes - emptyBytes - perValue * keys.length);
    expect(perValue).toBeGreaterThan(59_000);
    expect(perValue).toBeLessThan(60 * 1024);
    const seeded = JSON.stringify(snapshot);
    expect(Buffer.byteLength(seeded, "utf8")).toBe(targetBytes);
    fs.writeFileSync(statePath, seeded);
    const mesh = new MeshStore(root, 65_536, 100);
    expect(mesh.get(keys[0]!)?.value).toBe(entries[keys[0]!]!.value);
    // No flag: both Blood and TS must use the shared 32 MiB default.
    expect(JSON.parse(runStore(["mesh", statePath, "put", "small", "any", '"ok"', "a", "1"], undefined, 60_000))).toEqual({ ok: true, plan: "PutNext", version: 561, highWater: 561 });
    const before = fs.readFileSync(statePath);
    expect(before.byteLength).toBeLessThanOrEqual(maxBytes);
    expect(mesh.get("small")?.value).toBe("ok");
    const tooLargeValue = "y".repeat(60 * 1024);
    expect(before.byteLength + tooLargeValue.length).toBeGreaterThan(maxBytes);
    expect(JSON.parse(runStore(["mesh", statePath, "put", "too-large", "any", JSON.stringify(tooLargeValue), "a", "1"], undefined, 60_000))).toEqual({ ok: false, plan: "StateTooLarge", version: 0, highWater: 0 });
    expect(fs.readFileSync(statePath).equals(before)).toBe(true);
    expect(mesh.get("small")?.value).toBe("ok");
    expect(mesh.get(keys[0]!)?.value).toBe(entries[keys[0]!]!.value);
    expect(mesh.get("too-large")).toBeUndefined();
    const updated = await mesh.put({ key: "small", value: "TS still works", identity });
    expect(updated.version).toBe(562);
    expect(mesh.get("small")?.value).toBe("TS still works");
    expect(fs.statSync(statePath).size).toBeLessThanOrEqual(maxBytes);
  }, 120_000);

  it("validates --max-state-bytes and applies it to every decision subcommand", () => {
    const root = tempDir("pf-blood-decision-byte-limit-");
    const statePath = path.join(root, "state.json");
    for (const value of ["0", "-1", "abc", "1.5", "18446744073709551616"]) {
      const invalid = spawnSync(storeBin, ["mesh", statePath, "--max-state-bytes", value, "get", "key"], { encoding: "utf8", timeout: 20_000 });
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain("--max-state-bytes");
      expect(fs.existsSync(statePath)).toBe(false);
    }
    const id = "dec_ceiling01";
    const command = (limit: number, args: string[]): string[] => ["mesh", statePath, "--max-state-bytes", String(limit), ...args];
    expect(JSON.parse(runStore(command(4096, ["decision-raise", id, "Keep?", "a", "1", "0"]))).ok).toBe(true);
    const before = fs.readFileSync(statePath);
    for (const args of [
      ["decision-raise", "dec_ceiling02", "Too big?", "a", "1", "0"],
      ["decision-answer", id, "a", "yes", "2"],
      ["decision-cancel", id, "2"],
    ]) {
      expect(JSON.parse(runStore(command(before.byteLength, args))).plan).toBe("StateTooLarge");
      expect(fs.readFileSync(statePath).equals(before)).toBe(true);
    }
    expect(JSON.parse(runStore(command(before.byteLength, ["decision-get", id, "2"]))).status).toBe("open");
    for (const args of [
      ["decision-raise", "dec_ceiling02", "Too big?", "a", "1", "0"],
      ["decision-answer", id, "a", "yes", "2"],
      ["decision-cancel", id, "2"],
      ["decision-get", id, "2"],
    ]) {
      expect(spawnSync(storeBin, command(before.byteLength - 1, args), { encoding: "utf8", timeout: 20_000 }).status).toBe(1);
      expect(fs.readFileSync(statePath).equals(before)).toBe(true);
    }
    expect(JSON.parse(runStore(command(4096, ["decision-answer", id, "a", "yes", "2"]))).ok).toBe(true);
    expect(JSON.parse(runStore(command(4096, ["decision-get", id, "2"]))).status).toBe("answered");
    expect(JSON.parse(runStore(command(4096, ["decision-raise", "dec_ceiling02", "Cancel?", "a", "1", "0"]))).ok).toBe(true);
    expect(JSON.parse(runStore(command(4096, ["decision-cancel", "dec_ceiling02", "2"]))).ok).toBe(true);
  });

  it("propagates overdue decision expiry persistence failures without returning or writing stale state", async () => {
    const root = tempDir("pf-blood-expiry-ceiling-");
    const statePath = path.join(root, "state.json");
    const id = "dec_ceiling01";
    expect(JSON.parse(runStore(["mesh", statePath, "decision-raise", id, "Keep?", "a", "1", "2"])).ok).toBe(true);
    const before = fs.readFileSync(statePath);
    const ceiling = fs.statSync(statePath).size;
    const command = (limit: number, args: string[]): string[] => ["mesh", statePath, "--max-state-bytes", String(limit), ...args];
    const failed = spawnSync(storeBin, command(ceiling, ["decision-get", id, "3"]), { encoding: "utf8", timeout: 20_000 });
    expect(failed.status).toBe(1);
    expect(failed.stdout).not.toContain('"status":"open"');
    expect(failed.stdout.trim()).toBe("");
    expect(fs.readFileSync(statePath).equals(before)).toBe(true);
    for (const args of [["decision-answer", id, "a", "yes", "3"], ["decision-cancel", id, "3"]]) {
      expect(JSON.parse(runStore(command(ceiling, args)))).toEqual({ ok: false, plan: "StateTooLarge", version: 0, highWater: 0 });
      expect(fs.readFileSync(statePath).equals(before)).toBe(true);
    }
    expect(JSON.parse(runStore(command(ceiling + 1024, ["decision-get", id, "3"]))).status).toBe("expired");
    const readable = new DecisionStore(new MeshStore(root, 65_536, 100), { id: "a", name: "A", kind: "agent" }, () => 3);
    expect((await readable.get(id))?.status).toBe("expired");
    expect(fs.existsSync(path.join(root, ".lock"))).toBe(false);
  });

  it("matches TS mesh key validation without creating or changing snapshots and round-trips valid boundary keys", async () => {
    const invalidKeys = ["", "constructor", "prototype", "a/constructor/b", "foo:prototype", "__proto__", "foo:__proto__/bar", "bad key", "a".repeat(257), "/lead", "-leading", ".dot", "é"];
    const identity = { id: "ts", name: "TS", kind: "agent" as const };
    for (const seeded of [false, true]) {
      const root = tempDir("pf-blood-key-validation-");
      const statePath = path.join(root, "state.json");
      if (seeded) expect(JSON.parse(runStore(["mesh", statePath, "put", "alpha", "any", "1", "a", "1"])).ok).toBe(true);
      const before = seeded ? fs.readFileSync(statePath) : undefined;
      const mesh = new MeshStore(root, 65_536, 100);
      for (const key of invalidKeys) {
        for (const args of [["put", key, "any", "not json", "a", "1"], ["delete", key, "any"]]) {
          expect(JSON.parse(runStore(["mesh", statePath, ...args]))).toEqual({ ok: false, plan: "InvalidKey", version: 0, highWater: 0 });
        }
        expect(spawnSync(storeBin, ["mesh", statePath, "get", key], { encoding: "utf8", timeout: 20_000 }).status).toBe(1);
        expect(() => mesh.get(key)).toThrow("Invalid Fabric mesh key");
        await expect(mesh.put({ key, value: 1, identity })).rejects.toThrow("Invalid Fabric mesh key");
        await expect(mesh.delete({ key })).rejects.toThrow("Invalid Fabric mesh key");
        if (before) expect(fs.readFileSync(statePath).equals(before)).toBe(true);
        else expect(fs.existsSync(statePath)).toBe(false);
        expect(fs.existsSync(path.join(root, ".lock"))).toBe(false);
      }
    }
    const root = tempDir("pf-blood-valid-keys-");
    const statePath = path.join(root, "state.json");
    const mesh = new MeshStore(root, 65_536, 100);
    for (const key of ["a", "a".repeat(256), "a/constructor2", "x:my_prototype", "decisions/dec_12345678"]) {
      expect(JSON.parse(runStore(["mesh", statePath, "put", key, "any", '{"from":"blood"}', "a", "1"])).ok).toBe(true);
      expect(mesh.get(key)?.value).toEqual({ from: "blood" });
      await mesh.put({ key, value: { from: "ts" }, identity });
      expect(JSON.parse(runStore(["mesh", statePath, "get", key])).value).toEqual({ from: "ts" });
      expect(JSON.parse(runStore(["mesh", statePath, "delete", key, "any"])).ok).toBe(true);
      expect(mesh.get(key)).toBeUndefined();
    }
  });

  it("blocks Blood writes while TypeScript holds <mesh-root>/.lock and commits cleanly after release", async () => {
    const root = tempDir("pf-blood-lock-");
    const lockPath = path.join(root, ".lock");
    const statePath = path.join(root, "state.json");
    const token = "ts-hold-token-1";

    expect(tryAcquireShortLock(lockPath, formatShortLockOwner(token))).toBe(true);
    let released = false;
    try {
      const child = spawn(
        storeBin,
        ["mesh", statePath, "put", "locked-key", "any", '{"v":1}', "blood-actor", "1700000000000"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      const done = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      });

      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(child.exitCode).toBeNull();
      expect(fs.existsSync(statePath)).toBe(false);

      expect(releaseShortLock(lockPath, token)).toBe(true);
      released = true;

      const exitCode = await done;
      expect(exitCode, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ ok: true, plan: "PutNext", version: 1, highWater: 1 });
      expect(fs.existsSync(lockPath)).toBe(false);

      const tsStore = new MeshStore(root, 65_536, 100);
      expect(tsStore.get("locked-key")?.value).toEqual({ v: 1 });
    } finally {
      if (!released) releaseShortLock(lockPath, token);
    }
  });

  it("matches TS by preserving dead-PID locks with foreign or incomplete namespace identity", async () => {
    const exited = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore", timeout: 5_000 });
    expect(exited.status).toBe(0);
    const deadPid = exited.pid!;
    expect(deadPid).toBeGreaterThan(0);
    expect(() => process.kill(deadPid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));

    const local = JSON.parse(encodeOwnerIdentityLine()) as {
      hostname: string; pidNamespace?: string; bootId?: string; startedAt: number;
    };
    const cases = [{
      name: "foreign-host",
      identityLine: JSON.stringify({
        ...local, hostname: os.hostname() === "remote-host" ? "another-remote-host" : "remote-host",
      }),
    }];
    if (local.pidNamespace !== undefined || local.bootId !== undefined) {
      // A procfs-less writer might be in a different PID namespace on this host.
      cases.push({
        name: "hostname-only",
        identityLine: JSON.stringify({ hostname: os.hostname(), startedAt: local.startedAt }),
      });
    }

    if (local.bootId !== undefined) {
      cases.push({
        name: "different-boot",
        identityLine: JSON.stringify({
          ...local, bootId: local.bootId === "previous-boot" ? "earlier-boot" : "previous-boot",
        }),
      });
    }

    for (const { name, identityLine } of cases) {
      const createdAt = Date.now() - 60_000;
      expect(lockOwnerLiveness(deadPid, createdAt, identityLine), name).toBe("alive");
      expect(lockOwnerProvablyDead(deadPid, identityLine), name).toBe(false);
      const root = tempDir("pf-blood-parity-lock-");
      const lockPath = path.join(root, ".lock");
      const statePath = path.join(root, "state.json");
      const owner = `crashed-ts\n${deadPid}\n${createdAt}\n${identityLine}\n`;
      expect(tryAcquireShortLock(lockPath, owner)).toBe(true);
      const staleDate = new Date(createdAt);
      fs.utimesSync(lockPath, staleDate, staleDate);
      const child = spawn(
        storeBin,
        ["mesh", statePath, "put", "parity", "any", "1", "blood-actor", "1700000000000"],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 5_000 },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const done = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(child.exitCode, name).toBeNull();
        expect(fs.readFileSync(path.join(lockPath, "owner"), "utf8"), name).toBe(owner);
        expect(fs.existsSync(statePath), name).toBe(false);
        fs.rmSync(lockPath, { recursive: true });
        expect(await done, stderr).toBe(0);
        expect(JSON.parse(stdout)).toEqual({ ok: true, plan: "PutNext", version: 1, highWater: 1 });
        expect(fs.existsSync(lockPath)).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await done.catch(() => {});
      }
    }
  });

  it("recovers stale short-locks and abandoned claims on real filesystem without manual cleanup", () => {
    const root = tempDir("pf-blood-stale-lock-");
    const lockPath = path.join(root, ".lock");
    const statePath = path.join(root, "state.json");
    const staleAt = Date.now() - 60_000;
    const staleDate = new Date(staleAt);

    // 1. Portable POSIX case: stale partial lock + stale empty claim dir (> 30s old).
    const staleClaim = path.join(root, `.lock.reap-999999-t${staleAt}-abandoned`);
    fs.mkdirSync(lockPath, { mode: 0o700 });
    fs.writeFileSync(path.join(lockPath, "owner"), "partial-owner\n", "utf8");
    fs.utimesSync(lockPath, staleDate, staleDate);
    fs.mkdirSync(staleClaim, { mode: 0o700 });
    fs.utimesSync(staleClaim, staleDate, staleDate);

    const recovered = JSON.parse(
      runStore(["mesh", statePath, "put", "recovered", "any", '{"ok":true}', "blood-actor", "1700000000000"]),
    );
    expect(recovered).toEqual({ ok: true, plan: "PutNext", version: 1, highWater: 1 });
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(staleClaim)).toBe(false);
    const tsStore = new MeshStore(root, 65_536, 100);
    expect(tsStore.get("recovered")?.value).toEqual({ ok: true });

    // 2. Linux/macOS: same-namespace dead PID (from exited child) reaped immediately
    // even inside the 30s stale window, alongside a stale dead-owner claim directory.
    const exited = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
    expect(exited.status).toBe(0);
    const deadPid = exited.pid!;
    expect(deadPid).toBeGreaterThan(0);
    expect(() => process.kill(deadPid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
    if (process.platform === "linux") {
      expect(fs.existsSync(`/proc/${deadPid}/stat`)).toBe(false);
    }

    const identityLine = encodeOwnerIdentityLine();
    const freshDeadOwner = `dead-token\n${deadPid}\n${Date.now()}\n${identityLine}\n`;
    const staleDeadOwner = `stale-claim-token\n${deadPid}\n${staleAt}\n${identityLine}\n`;
    const deadClaim = path.join(root, `.lock.reap-${deadPid}-t${staleAt}-dead`);

    fs.mkdirSync(lockPath, { mode: 0o700 });
    fs.writeFileSync(path.join(lockPath, "owner"), freshDeadOwner, "utf8");
    fs.mkdirSync(deadClaim, { mode: 0o700 });
    fs.writeFileSync(path.join(deadClaim, "owner"), staleDeadOwner, "utf8");

    const started = Date.now();
    const recoveredFast = JSON.parse(
      runStore(["mesh", statePath, "put", "recovered-fast", "any", '{"fast":true}', "blood-actor", "1700000001000"]),
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(recoveredFast).toEqual({ ok: true, plan: "PutNext", version: 2, highWater: 2 });
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(deadClaim)).toBe(false);
    expect(tsStore.get("recovered-fast")?.value).toEqual({ fast: true });
  });

  it("refuses corrupt revision snapshots without rewriting, preserves updatedBy.sessionId, and normalizes legacy tombstones", async () => {
    const root = tempDir("pf-blood-integrity-");
    const statePath = path.join(root, "state.json");

    // 1. Refuse missing highWater on revisionFormat: 2 without rewriting.
    const missingClock = '{"format":1,"revisionFormat":2,"entries":{},"versions":{},"tombstoneOrder":[]}';
    fs.writeFileSync(statePath, missingClock, "utf8");
    const missingRes = spawnSync(
      storeBin,
      ["mesh", statePath, "put", "alpha", "any", '{"x":1}', "blood-actor", "1700000000000"],
      { encoding: "utf8" },
    );
    expect(missingRes.status).not.toBe(0);
    expect(fs.readFileSync(statePath, "utf8")).toBe(missingClock);

    // 2. Refuse undersized highWater without bumping or rewriting.
    const undersizedClock =
      '{"format":1,"revisionFormat":2,"entries":{},"versions":{"a":5},"tombstoneOrder":["a"],"highWater":3}';
    fs.writeFileSync(statePath, undersizedClock, "utf8");
    const underRes = spawnSync(
      storeBin,
      ["mesh", statePath, "put", "alpha", "any", '{"x":1}', "blood-actor", "1700000000000"],
      { encoding: "utf8" },
    );
    expect(underRes.status).not.toBe(0);
    expect(fs.readFileSync(statePath, "utf8")).toBe(undersizedClock);

    // 3. Preserve updatedBy.sessionId on untouched entries across unrelated Blood put & delete.
    const sidRoot = tempDir("pf-blood-sid-");
    const sidState = path.join(sidRoot, "state.json");
    const tsStore = new MeshStore(sidRoot, 65_536, 100);
    await tsStore.put({
      key: "alpha",
      value: { keep: true },
      identity: { id: "ts-a", name: "ts-a", kind: "agent", sessionId: "sess-keep-99" },
    });
    const betaPut = JSON.parse(
      runStore(["mesh", sidState, "put", "beta", "any", '{"b":2}', "blood-actor", "1700000001000"]),
    );
    expect(betaPut).toEqual({ ok: true, plan: "PutNext", version: 2, highWater: 2 });
    const betaDel = JSON.parse(runStore(["mesh", sidState, "delete", "beta", "2"]));
    expect(betaDel).toEqual({ ok: true, plan: "DeleteNext", version: 3, highWater: 3 });

    expect(tsStore.get("alpha")?.updatedBy).toEqual({
      id: "ts-a",
      name: "ts-a",
      kind: "agent",
      sessionId: "sess-keep-99",
    });
    const bloodAlpha = JSON.parse(runStore(["mesh", sidState, "get", "alpha"]));
    expect(bloodAlpha.updatedBy).toEqual({
      id: "ts-a",
      name: "ts-a",
      kind: "agent",
      sessionId: "sess-keep-99",
    });

    // 4. Seed legacy format:1 snapshot without highWater/tombstoneOrder and normalize absent tombstones.
    const legacyRoot = tempDir("pf-blood-legacy-mesh-");
    const legacyState = path.join(legacyRoot, "state.json");
    fs.writeFileSync(
      legacyState,
      '{"format":1,"entries":{},"versions":{"a":1,"b":2,"c":3}}',
      "utf8",
    );
    const putD = JSON.parse(
      runStore(["mesh", legacyState, "put", "d", "any", '{"d":4}', "blood-actor", "1700000002000"]),
    );
    expect(putD).toEqual({ ok: true, plan: "PutNext", version: 4, highWater: 4 });
    const saved = JSON.parse(fs.readFileSync(legacyState, "utf8")) as {
      revisionFormat: number;
      highWater: number;
      tombstoneOrder: string[];
    };
    expect(saved.revisionFormat).toBe(2);
    expect(saved.highWater).toBe(4);
    expect([...saved.tombstoneOrder].sort()).toEqual(["a", "b", "c"]);
    const legacyTs = new MeshStore(legacyRoot, 65_536, 100);
    expect(legacyTs.get("d")?.value).toEqual({ d: 4 });
  });

  it("rejects invalid decision IDs and titles before creating state or changing an existing snapshot", async () => {
    const dir = tempDir();
    const statePath = path.join(dir, "state.json");
    const mesh = new MeshStore(dir, 65_536, 100);
    const decisions = new DecisionStore(mesh, { id: "root", name: "Root", kind: "agent" }, () => 1000);
    const invalidIds = ["d1", "dec_short", "dec_bad!char123", `dec_${"a".repeat(65)}`, "dec_éabcdefg"];
    for (const seeded of [false, true]) {
      if (seeded) runStore(["mesh", statePath, "decision-raise", "dec_existing1", "Keep", "root", "1000", "0"]);
      const before = seeded ? fs.readFileSync(statePath, "utf8") : undefined;
      for (const id of invalidIds) {
        for (const args of [
          ["decision-raise", id, "Title", "root", "1000", "0"],
          ["decision-answer", id, "bob", "yes", "2000"],
          ["decision-cancel", id, "2000"],
        ]) {
          expect(JSON.parse(runStore(["mesh", statePath, ...args]))).toEqual({ ok: false, plan: "InvalidId", version: 0, highWater: 0 });
        }
        const result = spawnSync(storeBin, ["mesh", statePath, "decision-get", id, "2000"], { encoding: "utf8", timeout: 20_000 });
        expect(result.status).not.toBe(0);
        await expect(decisions.get(id)).rejects.toThrow("Invalid decision id");
        if (seeded) expect(fs.readFileSync(statePath, "utf8")).toBe(before);
        else expect(fs.existsSync(statePath)).toBe(false);
        expect(fs.existsSync(path.join(dir, ".lock"))).toBe(false);
      }
      for (const title of ["", " \t\n", "a".repeat(201), "😀".repeat(101)]) {
        expect(JSON.parse(runStore(["mesh", statePath, "decision-raise", "dec_title001", title, "root", "1000", "0"])).plan).toBe("InvalidTitle");
        if (seeded) expect(fs.readFileSync(statePath, "utf8")).toBe(before);
        else expect(fs.existsSync(statePath)).toBe(false);
      }
    }
    for (const id of ["dec_Az09_-ab", `dec_${"z".repeat(64)}`]) {
      expect(JSON.parse(runStore(["mesh", statePath, "decision-raise", id, "😀".repeat(100), "root", "1000", "0"])).ok).toBe(true);
      expect((await decisions.get(id))?.title).toBe("😀".repeat(100));
    }
  });

  it("matches TS answer limits in UTF-16 units for text and option answers without invalid writes", async () => {
    for (const options of [false, true]) {
      for (const [text, accepted] of [
        ["a".repeat(4000), true], ["a".repeat(4001), false],
        ["😀".repeat(2000), true], ["😀".repeat(2001), false],
      ] as const) {
        const dir = tempDir();
        const statePath = path.join(dir, "state.json");
        const mesh = new MeshStore(dir, 65_536, 100);
        const decisions = new DecisionStore(mesh, { id: "root", name: "Root", kind: "agent" }, () => 1000);
        const original = await decisions.raise({ title: "Boundary", ...(options ? { options: [{ id: "approve", label: "Approve" }] } : {}) });
        const before = fs.readFileSync(statePath, "utf8");
        const input = { text, ...(options ? { optionId: "approve" } : {}) };
        const meta = { answeredBy: "bob", via: "blood-store" };
        const expected = accepted ? await decisions.answer(original.id, input, meta) : undefined;
        if (!accepted) await expect(decisions.answer(original.id, input, meta)).rejects.toThrow("exceeds 4000");
        fs.writeFileSync(statePath, before);
        const result = JSON.parse(runStore(["mesh", statePath, "decision-answer", original.id, "bob", text, "1000", ...(options ? ["approve"] : [])]));
        if (accepted) {
          expect(result.ok).toBe(true);
          expect(JSON.parse(runStore(["mesh", statePath, "decision-get", original.id, "1000"]))).toEqual(expected);
          expect(await decisions.get(original.id)).toEqual(expected);
        } else {
          expect(result.plan).toBe("InvalidAnswer");
          expect(fs.readFileSync(statePath, "utf8")).toBe(before);
        }
      }
    }
  });

  it("preserves explicitly empty CLI option and text answers exactly like DecisionStore.answer", async () => {
    for (const options of [false, true]) {
      const dir = tempDir();
      const statePath = path.join(dir, "state.json");
      const decisions = new DecisionStore(new MeshStore(dir, 65_536, 100), { id: "root", name: "Root", kind: "agent" }, () => 1000);
      const original = await decisions.raise({ title: "Empty text", ...(options ? { options: [{ id: "approve", label: "Approve" }] } : {}) });
      const before = fs.readFileSync(statePath, "utf8");
      const expected = await decisions.answer(original.id, { ...(options ? { optionId: "approve" } : {}), text: "" }, { answeredBy: "bob", via: "blood-store" });
      fs.writeFileSync(statePath, before);
      expect(JSON.parse(runStore(["mesh", statePath, "decision-answer", original.id, "bob", "", "1000", ...(options ? ["approve"] : [])])).ok).toBe(true);
      const got = JSON.parse(runStore(["mesh", statePath, "decision-get", original.id, "1000"]));
      expect(got.answer).toHaveProperty("text", "");
      expect(got).toEqual(expected);
      expect(await decisions.get(original.id)).toEqual(expected);
    }
  });

  it("enforces DecisionCas raise, single-winner answer, conflict rejection, and lazy expiry", () => {
    const dir = tempDir("pf-blood-decisions-");
    const statePath = path.join(dir, "state.json");

    const raise1 = JSON.parse(
      runStore(["mesh", statePath, "decision-raise", "dec_blood0001", "Ship?", "lead", "1000", "5000"]),
    );
    expect(raise1).toEqual({ ok: true, plan: "PutNext", version: 1, highWater: 1 });

    const ans1 = JSON.parse(
      runStore(["mesh", statePath, "decision-answer", "dec_blood0001", "reviewer", "yes", "2000"]),
    );
    expect(ans1).toEqual({ ok: true, plan: "PutNext", version: 2, highWater: 2 });

    const ans2 = JSON.parse(
      runStore(["mesh", statePath, "decision-answer", "dec_blood0001", "other", "no", "2500"]),
    );
    expect(ans2.ok).toBe(false);
    expect(ans2.plan).toBe("Conflict");

    const dec1 = JSON.parse(runStore(["mesh", statePath, "decision-get", "dec_blood0001", "2500"]));
    expect(dec1.status).toBe("answered");
    expect(dec1.deadline).toBe(5000);
    expect(dec1).not.toHaveProperty("expiresAt");
    expect(dec1.answer).toEqual({ answeredBy: "reviewer", text: "yes", via: "blood-store", at: 2000 });
    expect(dec1).not.toHaveProperty("answeredBy");

    const raise2 = JSON.parse(
      runStore(["mesh", statePath, "decision-raise", "dec_blood0002", "Timeout?", "lead", "1000", "3000"]),
    );
    expect(raise2.ok).toBe(true);

    const dec2AtExpiry = JSON.parse(runStore(["mesh", statePath, "decision-get", "dec_blood0002", "3000"]));
    expect(dec2AtExpiry.status).toBe("expired");

    const lateAns = JSON.parse(
      runStore(["mesh", statePath, "decision-answer", "dec_blood0002", "reviewer", "late", "3001"]),
    );
    expect(lateAns.ok).toBe(false);
    expect(lateAns.plan).toBe("Expired");
  });

  it("answers TS approval options losslessly and rejects wrong or missing optionId without a write", async () => {
    const dir = tempDir("pf-blood-decision-options-");
    const statePath = path.join(dir, "state.json");
    const mesh = new MeshStore(dir, 65_536, 100);
    const identity = { id: "worker-1", name: "Worker", kind: "agent" as const };
    const decisions = new DecisionStore(mesh, identity, () => 1000);
    const original = await decisions.raise({
      kind: "approval", title: "Ship?", body: "Full approval context",
      options: [{ id: "approve", label: "Approve" }, { id: "reject", label: "Reject" }],
      holder: "root", onExpire: "escalate",
      escalation: { chain: ["root", "user"], hopTimeoutMs: 2000, onFinal: "default" },
      defaultOptionId: "reject",
    }, { participantId: "worker-1", sessionId: "sess-dec-1" });
    // A future writer may extend either the record or its nested metadata.
    const extended = { ...original, future: { nested: [null, 42, "keep"] }, history: [
      { holder: "worker-0", until: 999, reason: "escalated", text: "retained", by: "root" },
    ] };
    await mesh.put({ key: `decisions/${original.id}`, value: extended, identity });
    const before = fs.readFileSync(statePath, "utf8");
    for (const optionArgs of [[], ["wrong"]]) {
      expect(JSON.parse(runStore([
        "mesh", statePath, "decision-answer", original.id, "blood-user", "approved", "2000", ...optionArgs,
      ]))).toEqual({ ok: false, plan: "InvalidAnswer", version: 0, highWater: 0 });
      expect(fs.readFileSync(statePath, "utf8")).toBe(before);
    }
    expect(JSON.parse(runStore([
      "mesh", statePath, "decision-answer", original.id, "blood-user", "approved", "2000", "approve",
    ])).ok).toBe(true);
    const expected = { ...extended, status: "answered", answer: {
      optionId: "approve", text: "approved", answeredBy: "blood-user", via: "blood-store", at: 2000,
    } };
    expect(await decisions.get(original.id)).toEqual(expected);
    expect(mesh.get(`decisions/${original.id}`)?.value).toEqual(expected);
    expect(JSON.parse(runStore(["mesh", statePath, "decision-get", original.id, "2000"]))).toEqual(expected);
  });

  it("expires past TS deadlines with default answers and every escalation hop before refusing late answers", async () => {
    const dir = tempDir("pf-blood-decision-expiry-");
    const statePath = path.join(dir, "state.json");
    const mesh = new MeshStore(dir, 65_536, 100);
    const identity = { id: "worker-1", name: "Worker", kind: "agent" as const };
    let now = 1000;
    const decisions = new DecisionStore(mesh, identity, () => now);
    for (const escalate of [false, true]) {
      now = 1000;
      const original = await decisions.raise({
        kind: "approval", title: "Past deadline", body: "Keep expiry context",
        options: [{ id: "approve", label: "Approve" }, { id: "reject", label: "Reject" }],
        holder: "root", deadline: 2000, onExpire: escalate ? "escalate" : "default",
        ...(escalate ? { escalation: { chain: ["root", "user", "supervisor:lead"], hopTimeoutMs: 2000, onFinal: "default" } } : {}),
        defaultOptionId: "reject",
      }, { participantId: "worker-1", sessionId: "sess-dec-1" });
      now = escalate ? 6000 : 2000;
      expect(JSON.parse(runStore([
        "mesh", statePath, "decision-answer", original.id, "late-user", "too late", String(now), "approve",
      ])).plan).toBe("Expired");
      const expected = applyDecisionDeadline(original, now);
      expect(expected.status).toBe("expired");
      expect(expected.answer).toEqual({ optionId: "reject", answeredBy: "deadline", via: "expiry", at: now });
      if (escalate) {
        expect(expected.escalation?.hop).toBe(2);
        expect(expected.history).toEqual([
          { holder: "root", until: 2000, reason: "expired" },
          { holder: "user", until: 4000, reason: "expired" },
        ]);
      }
      expect(mesh.get(`decisions/${original.id}`)?.value).toEqual(expected);
      expect(await decisions.get(original.id)).toEqual(expected);
    }
  });

  it("persists still-open TS escalation hops and can answer or cancel at the new holder", async () => {
    const dir = tempDir("pf-blood-decision-hops-");
    const statePath = path.join(dir, "state.json");
    const mesh = new MeshStore(dir, 65_536, 100);
    const identity = { id: "root", name: "Root", kind: "agent" as const };
    const decisions = new DecisionStore(mesh, identity, () => 1000);
    for (const operation of ["decision-get", "decision-answer", "decision-cancel"]) {
      const original = await decisions.raise({
        title: "Escalate first", holder: "root", body: "Keep me", onExpire: "escalate",
        escalation: { chain: ["root", "user"], hopTimeoutMs: 2000, onFinal: "cancel" },
      });
      const atHop = applyDecisionDeadline(original, 3000);
      expect(atHop.status).toBe("open");
      const args = operation === "decision-answer" ? [original.id, "reviewer", "yes", "3000"] : [original.id, "3000"];
      const result = JSON.parse(runStore(["mesh", statePath, operation, ...args]));
      if (operation === "decision-get") expect(result).toEqual(atHop);
      else expect(result.ok).toBe(true);
      const expected = operation === "decision-get" ? atHop : {
        ...atHop, status: operation === "decision-answer" ? "answered" : "cancelled",
        answer: { answeredBy: operation === "decision-answer" ? "reviewer" : "decision", via: "blood-store", at: 3000,
          ...(operation === "decision-answer" ? { text: "yes" } : {}) },
      };
      expect(await decisions.get(original.id)).toEqual(expected);
    }
  });

  it("reads Blood-raised TS records, answers them through DecisionStore and returns the complete nested answer", async () => {
    const dir = tempDir("pf-blood-decision-to-ts-");
    const statePath = path.join(dir, "state.json");
    const id = "dec_blood12345";
    expect(JSON.parse(runStore(["mesh", statePath, "decision-raise", id, "From Blood?", "root", "1000", "0"])).ok).toBe(true);
    const decisions = new DecisionStore(new MeshStore(dir, 65_536, 100), {
      id: "ts-user", name: "TS User", kind: "agent",
    }, () => 2000);
    const original = await decisions.get(id);
    expect(original).toEqual({
      id, kind: "question", title: "From Blood?", input: "text", raisedBy: { participantId: "root" },
      holder: "root", createdAt: 1000, onExpire: "cancel", status: "open",
    });
    const answered = await decisions.answer(id, { text: "from-ts" }, { answeredBy: "ts-user", via: "cli" });
    expect(answered.status).toBe("answered");
    expect(answered.answer?.text).toBe("from-ts");
    expect(JSON.parse(runStore(["mesh", statePath, "decision-get", id, "2000"]))).toEqual(answered);
  });

  it("rejects malformed persisted TS deadlines without rewriting the record and ignores legacy expiresAt", async () => {
    const dir = tempDir("pf-blood-decision-malformed-");
    const statePath = path.join(dir, "state.json");
    const mesh = new MeshStore(dir, 65_536, 100);
    const identity = { id: "ts", name: "TS", kind: "agent" as const };
    const original = { id: "dec_malformed1", title: "Validate", status: "open", createdAt: 0, future: { keep: true } };
    for (const deadline of [null, "1000", -1, 1.5, true, {}]) {
      await mesh.put({ key: `decisions/${original.id}`, value: { ...original, deadline }, identity });
      const before = fs.readFileSync(statePath, "utf8");
      for (const args of [
        ["decision-get", original.id, "2000"],
        ["decision-answer", original.id, "user", "yes", "2000"],
        ["decision-cancel", original.id, "2000"],
      ]) {
        const result = spawnSync(storeBin, ["mesh", statePath, ...args], { encoding: "utf8", timeout: 20_000 });
        expect(result.status).not.toBe(0);
        expect(fs.readFileSync(statePath, "utf8")).toBe(before);
      }
    }
    const legacy = { ...original, expiresAt: 1 };
    await mesh.put({ key: `decisions/${original.id}`, value: legacy, identity });
    const before = fs.readFileSync(statePath, "utf8");
    expect(JSON.parse(runStore(["mesh", statePath, "decision-get", original.id, "2000"]))).toEqual(legacy);
    expect(fs.readFileSync(statePath, "utf8")).toBe(before);
  });

  it("interoperates bidirectionally with TypeScript DaemonIndexDb over WAL and migrates legacy schemas", async () => {
    const dir = tempDir("pf-blood-index-db-");
    const dbPath = path.join(dir, "index.db");
    const worktree = {
      gitRoot: "/tmp/proj",
      path: "/tmp/proj/.wt",
      cwd: "/tmp/proj/.wt",
      branch: "feat",
    };
    const worktreeJson = JSON.stringify(worktree);

    // 4A: Blood -> Node DaemonIndexDb + PRAGMA integrity_check
    expect(runStore(["index-db", dbPath, "init"]).trim()).toBe("ok");
    expect(
      runStore([
        "index-db",
        dbPath,
        "upsert",
        "c-blood",
        "2",
        "dur-1",
        "agent",
        "worker-a",
        "/tmp/proj",
        "running",
        "3",
        "7",
        "1000",
        "2000",
        worktreeJson,
      ]).trim(),
    ).toBe("ok");
    expect(runStore(["index-db", dbPath, "checkpoint"]).trim()).toBe("ok");

    const rawCheck = new DatabaseSync(dbPath);
    try {
      const checkRows = rawCheck.prepare("PRAGMA integrity_check").all() as Array<{
        integrity_check: string;
      }>;
      expect(checkRows).toEqual([{ integrity_check: "ok" }]);
    } finally {
      rawCheck.close();
    }

    const tsDb = await DaemonIndexDb.open(dbPath);
    try {
      const bloodSummary = tsDb.get("c-blood");
      expect(bloodSummary).toMatchObject({
        id: "c-blood",
        shardId: 2,
        durableId: "dur-1",
        kind: "agent",
        name: "worker-a",
        cwd: "/tmp/proj",
        status: "running",
        turns: 3,
        toolCalls: 7,
        createdAt: 1000,
        updatedAt: 2000,
        worktree,
      });

      // 4B: TS live uncheckpointed WAL write -> Blood get & list (ordered by updated_at DESC)
      const nodeWorktree = {
        gitRoot: "/tmp/proj",
        path: "/tmp/proj/.wt-node",
        cwd: "/tmp/proj/.wt-node",
        branch: "feat-node",
      };
      tsDb.upsert({
        id: "c-node",
        shardId: 4,
        durableId: "dur-2",
        kind: "agent",
        name: "worker-b",
        cwd: "/tmp/proj",
        status: "completed",
        fullCodeMode: true,
        turns: 5,
        toolCalls: 11,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        worktree: nodeWorktree,
        createdAt: 3000,
        updatedAt: 5000,
      });

      // Keep tsDb open without manual checkpoint so Blood reads directly from live WAL.
      const nodeRowLine = runStore(["index-db", dbPath, "get", "c-node"]).trimEnd();
      const nodeCols = nodeRowLine.split("\t");
      expect(nodeCols[0]).toBe("c-node");
      expect(nodeCols[1]).toBe("4");
      expect(nodeCols[2]).toBe("dur-2");
      expect(nodeCols[3]).toBe("agent");
      expect(nodeCols[4]).toBe("worker-b");
      expect(nodeCols[5]).toBe("/tmp/proj");
      expect(nodeCols[6]).toBe("completed");
      expect(nodeCols[7]).toBe("5");
      expect(nodeCols[8]).toBe("11");
      expect(nodeCols[9]).toBe("3000");
      expect(nodeCols[10]).toBe("5000");
      expect(JSON.parse(nodeCols[11]!)).toEqual(nodeWorktree);

      const listLines = runStore(["index-db", dbPath, "list", "5"]).trimEnd().split("\n");
      expect(listLines.map((line) => line.split("\t")[0])).toEqual(["c-node", "c-blood"]);
    } finally {
      tsDb.close();
    }

    // 4C: Legacy 20-column schema (missing worktree_json) -> Blood live PRAGMA table_info migration -> TS read/write -> Blood read
    const legacyPath = path.join(dir, "legacy.db");
    const legacyRaw = new DatabaseSync(legacyPath);
    try {
      legacyRaw.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          shard_id INTEGER NOT NULL,
          durable_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          name TEXT NOT NULL,
          cwd TEXT NOT NULL,
          project_root TEXT,
          mesh_root TEXT,
          parent_id TEXT,
          root_id TEXT,
          status TEXT NOT NULL,
          model TEXT,
          thinking TEXT,
          full_code_mode INTEGER NOT NULL DEFAULT 1,
          turns INTEGER NOT NULL DEFAULT 0,
          tool_calls INTEGER NOT NULL DEFAULT 0,
          usage_json TEXT NOT NULL DEFAULT '{}',
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      legacyRaw
        .prepare(
          `INSERT INTO conversations (
            id, shard_id, durable_id, kind, name, cwd, status, full_code_mode, turns, tool_calls, usage_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("c-legacy", 1, "dur-old", "session", "old-sess", "/tmp/old", "completed", 1, 2, 4, "{}", 100, 200);
    } finally {
      legacyRaw.close();
    }

    expect(runStore(["index-db", legacyPath, "init"]).trim()).toBe("ok");

    const migratedDb = await DaemonIndexDb.open(legacyPath);
    const afterWorktree = {
      gitRoot: "/tmp/old",
      path: "/tmp/old/.wt-after",
      cwd: "/tmp/old/.wt-after",
      branch: "migrated",
    };
    try {
      expect(migratedDb.get("c-legacy")).toMatchObject({
        id: "c-legacy",
        shardId: 1,
        durableId: "dur-old",
        name: "old-sess",
        status: "completed",
      });
      migratedDb.upsert({
        id: "c-after",
        shardId: 3,
        durableId: "dur-after",
        kind: "agent",
        name: "after-mig",
        cwd: "/tmp/old",
        status: "idle",
        fullCodeMode: true,
        turns: 1,
        toolCalls: 2,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        worktree: afterWorktree,
        createdAt: 400,
        updatedAt: 500,
      });
    } finally {
      migratedDb.close();
    }

    const afterCols = runStore(["index-db", legacyPath, "get", "c-after"]).trimEnd().split("\t");
    expect(afterCols[0]).toBe("c-after");
    expect(JSON.parse(afterCols[11]!)).toEqual(afterWorktree);
  });
});
