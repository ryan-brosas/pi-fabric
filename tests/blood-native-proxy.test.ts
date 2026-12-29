import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { NativeExecForwarderPool, resolveNativeExecBinary } from "../src/core/native-exec-forwarder.js";
import { createBinaryClientFrameDecoder, encodeBinaryHostMessage, type ClientToHostMessage } from "../src/cli/host/protocol.js";

// The build gate writes this path. An override also permits differential testing
// against the reference Rust worker, without silently skipping a missing binary.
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

const explicitBin = Boolean(process.env.BLOOD_NATIVE_TEST_BIN);
const defaultBin = process.env.BLOOD_NATIVE_TEST_BIN ?? "/tmp/pf-blood-native-test-bin";
const canRun = process.platform !== "win32" && (hasExecutable(defaultBin) || hasBloodToolchain());
let bin = defaultBin;
let buildDir = "";
const cleanup: Array<() => void | Promise<void>> = [];
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-blood-test-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function u16(n: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(n);
  return out;
}
function u32(n: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(n >>> 0);
  return out;
}
function string(s: string): Buffer {
  const data = Buffer.from(s);
  return Buffer.concat([u16(data.length), data]);
}
interface Request {
  id: number;
  cwd: string;
  argv: string[];
  flags?: number;
  timeout?: number;
  limit?: number;
  set?: string[];
  unset?: string[];
}
function execFrame(r: Request): Buffer {
  const set = r.set ?? [];
  const unset = r.unset ?? [];
  const body = Buffer.concat([
    u32(r.id), Buffer.from([r.flags ?? 0]), u32(r.timeout ?? 0), u32(r.limit ?? 0),
    string(r.cwd), u16(r.argv.length), ...r.argv.map(string),
    u16(set.length), ...set.map(string), u16(unset.length), ...unset.map(string),
  ]);
  return Buffer.concat([Buffer.from([1]), u32(body.length), body]);
}
interface Reply {
  pids: number[];
  chunks: Buffer[];
  code: number;
  outcome: number;
  dropped: number;
}
interface Pending {
  pids: number[];
  chunks: Buffer[];
  resolve: (r: Reply) => void;
  reject: (e: Error) => void;
  onPid: ((pid: number) => void) | undefined;
}

class Worker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly ready: Promise<void>;
  readonly #pending = new Map<number, Pending>();
  #data: Buffer = Buffer.alloc(0);
  #ready = false;
  #failed: Error | undefined;
  #resolveReady!: () => void;
  #rejectReady!: (e: Error) => void;
  stderr = "";

  constructor() {
    this.child = spawn(bin, ["--exec-worker"]);
    this.ready = new Promise<void>((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (s: string) => { this.stderr += s; });
    this.child.on("error", (e) => this.#fail(e));
    this.child.on("exit", (code, signal) => this.#fail(new Error(`worker exited: ${code}/${signal}; ${this.stderr}`)));
    this.child.stdout.on("data", (data: Buffer) => {
      this.#data = Buffer.concat([this.#data, data]);
      try { this.#drain(); } catch (e) { this.#fail(e instanceof Error ? e : new Error(String(e))); }
    });
    cleanup.push(() => this.close());
  }

  #fail(e: Error): void {
    if (this.#failed) return;
    this.#failed = e;
    if (!this.#ready) this.#rejectReady(e);
    for (const p of this.#pending.values()) p.reject(e);
    this.#pending.clear();
  }

  #drain(): void {
    if (!this.#ready) {
      if (this.#data.length < 4) return;
      if (this.#data.subarray(0, 4).toString("ascii") !== "PFX2") throw new Error("bad PFX2 banner");
      this.#data = this.#data.subarray(4);
      this.#ready = true;
      this.#resolveReady();
    }
    while (this.#data.length >= 9) {
      const tag = this.#data[0]!;
      const id = this.#data.readUInt32LE(1);
      const pending = this.#pending.get(id);
      if (!pending) throw new Error(`unexpected job ${id}`);
      if (tag === 1) {
        const pid = this.#data.readUInt32LE(5);
        pending.pids.push(pid);
        pending.onPid?.(pid);
        this.#data = this.#data.subarray(9);
      } else if (tag === 2) {
        const len = this.#data.readUInt32LE(5);
        if (len === 0 || len > 32_768) throw new Error(`invalid DATA length ${len}`);
        if (this.#data.length < 9 + len) return;
        pending.chunks.push(Buffer.from(this.#data.subarray(9, 9 + len)));
        this.#data = this.#data.subarray(9 + len);
      } else if (tag === 3) {
        if (this.#data.length < 14) return;
        pending.resolve({
          pids: pending.pids, chunks: pending.chunks,
          code: this.#data.readInt32LE(5), outcome: this.#data[9]!, dropped: this.#data.readUInt32LE(10),
        });
        this.#pending.delete(id);
        this.#data = this.#data.subarray(14);
      } else {
        throw new Error(`unexpected frame tag ${tag}`);
      }
    }
  }

  async send(id: number, frame: Buffer, onPid?: (pid: number) => void): Promise<Reply> {
    await this.ready;
    if (this.#failed) throw this.#failed;
    const result = new Promise<Reply>((resolve, reject) => {
      this.#pending.set(id, { pids: [], chunks: [], resolve, reject, onPid });
    });
    this.child.stdin.write(frame);
    return result;
  }

  exec(r: Request, onPid?: (pid: number) => void): Promise<Reply> {
    return this.send(r.id, execFrame(r), onPid);
  }

  cancel(id: number): void {
    this.child.stdin.write(Buffer.concat([Buffer.from([2]), u32(id)]));
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, "exit");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 1000);
    this.child.stdin.end();
    try { await exited; } finally { clearTimeout(timer); }
  }
}
const output = (reply: Reply): string => Buffer.concat(reply.chunks).toString("utf8");

describe.skipIf(!requireBlood && !explicitBin && !canRun)("blood/native_proxy", () => {
  beforeAll(() => {
    expect(process.platform).not.toBe("win32");
    if (!hasExecutable(bin) && !explicitBin && hasBloodToolchain()) {
      buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-blood-native-bin-"));
      bin = path.join(buildDir, "native_proxy");
      const result = spawnSync(process.execPath, [path.resolve("scripts/build-blood-native-proxy.mjs"), "--out", bin], {
        encoding: "utf8", timeout: 180_000,
        env: { ...process.env, PATH: [path.dirname(resolveBloodBinary()), process.env.PATH ?? ""].join(path.delimiter) },
      });
      if (result.status !== 0) throw new Error(`Blood build failed: ${result.stdout} ${result.stderr}`);
    }
    fs.accessSync(bin, fs.constants.X_OK);
  }, 180_000);

  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });
  afterAll(() => { if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true }); });

  describe("Blood PFX2 native worker", () => {
    it("drains descendants holding capture open after the leader exits", async () => {
      const r = await new Worker().exec({ id: 201, cwd: tempDir(), argv: ["/bin/sh", "-c", "(sleep 0.15; printf late) &"] });
      expect([r.code, r.outcome, output(r)]).toEqual([0, 0, "late"]);
    });

    it("times out descendants holding capture open after the leader exits", async () => {
      const start = Date.now();
      const r = await new Worker().exec({ id: 202, cwd: tempDir(), argv: ["/bin/sh", "-c", "(sleep 5; printf never) &"], timeout: 150 });
      expect(r.outcome).toBe(1);
      expect(output(r)).toBe("");
      expect(Date.now() - start).toBeLessThan(3000);
    });

    it("reaps completed runners while stdin remains idle", async () => {
      const w = new Worker();
      const r = await w.exec({ id: 203, cwd: tempDir(), argv: ["/bin/true"] });
      expect(r.outcome).toBe(0);
      await delay(100);
      const ps = spawnSync("ps", ["-o", "stat=", "--ppid", String(w.child.pid)], { encoding: "utf8" });
      expect(ps.error).toBeUndefined();
      expect(ps.stdout.trim().split(/\s+/).filter(Boolean).some((stat) => stat.startsWith("Z"))).toBe(false);
    });

    it("dispatches by argv[0] symlink and returns the banner on clean EOF", () => {
      const link = path.join(tempDir(), "pi-fabric-exec-test");
      fs.symlinkSync(bin, link);
      const r = spawnSync(link, [], { input: Buffer.alloc(0), timeout: 3000 });
      expect(r.status).toBe(0);
      expect(r.stdout.toString("ascii")).toBe("PFX2");
    });

    it("executes direct argv with merged streams, cwd and environment deltas", async () => {
      const cwd = tempDir();
      const w = new Worker();
      const r = await w.exec({
        id: 7, cwd, argv: [process.execPath, "-e", "process.stdout.write(process.cwd()+':'+process.env.PFX_TEST+':'+String(process.env.PATH));process.stderr.write(':ERR')"],
        set: ["PFX_TEST=value"], unset: ["PATH"],
      });
      expect(r.pids).toHaveLength(1);
      expect(r.pids[0]).toBeGreaterThan(0);
      expect({ code: r.code, outcome: r.outcome, dropped: r.dropped }).toEqual({ code: 0, outcome: 0, dropped: 0 });
      expect(output(r)).toBe(`${cwd}:value:undefined:ERR`);
    });

    it("executes builtins, chains, pipes, assignments and ordered redirects", async () => {
      const cwd = tempDir();
      fs.mkdirSync(path.join(cwd, "sub"));
      const w = new Worker();
      const commands = [
        ["cd sub && pwd", `${path.join(cwd, "sub")}\n`],
        ["false && /bin/echo bad || /bin/echo good; /bin/echo after", "good\nafter\n"],
        ["HELLO=world /usr/bin/env | /bin/grep ^HELLO=", "HELLO=world\n"],
        ["/bin/sh -c 'printf out; printf err >&2' >/dev/null 2>&1", ""],
        ["/bin/sh -c 'printf out; printf err >&2' 2>&1 >/dev/null", "err"],
        ["/bin/sh -c 'printf out; printf err >&2' 2>/dev/null | /bin/cat", "out"],
      ] as const;
      for (let i = 0; i < commands.length; i++) {
        const [command, expected] = commands[i]!;
        const r = await w.exec({ id: 20 + i, cwd, argv: [command], flags: 1 });
        expect({ code: r.code, outcome: r.outcome, text: output(r) }, command).toEqual({ code: 0, outcome: 0, text: expected });
      }
    });

    it("falls back before side effects on unsupported or missing commands", async () => {
      const cwd = tempDir();
      const w = new Worker();
      for (const [i, command] of ["ls *.ts", "echo $HOME", "true && /bin/cat >file", "pi-fabric-no-such-program-xyz"].entries()) {
        const r = await w.exec({ id: 40 + i, cwd, argv: [command], flags: 1 });
        expect([r.code, r.outcome, r.pids.length, output(r)], command).toEqual([-1, 3, 0, ""]);
      }
      const file = path.join(cwd, "once");
      const command = `/usr/bin/touch '${file}' && pi-fabric-no-such-program-xyz`;
      const r = await w.exec({ id: 50, cwd, argv: [command], flags: 1 });
      expect([r.code, r.outcome]).toEqual([127, 0]);
      expect(fs.existsSync(file)).toBe(true);
    });

    it("caps output, accounts for dropped bytes, and never emits empty or oversized chunks", async () => {
      const w = new Worker();
      const r = await w.exec({ id: 60, cwd: tempDir(), argv: [process.execPath, "-e", "process.stdout.write('X'.repeat(200000))"], limit: 4096 });
      expect([r.code, r.outcome, r.dropped]).toEqual([0, 0, 200000 - 4096]);
      expect(Buffer.concat(r.chunks)).toEqual(Buffer.alloc(4096, "X"));
      const unlimited = await w.exec({ id: 61, cwd: tempDir(), argv: [process.execPath, "-e", "process.stdout.write('Y'.repeat(100000))"] });
      expect([unlimited.code, unlimited.outcome, unlimited.dropped]).toEqual([0, 0, 0]);
      expect(Buffer.concat(unlimited.chunks)).toEqual(Buffer.alloc(100000, "Y"));
    });

    it("recovers from a malformed payload with a readable job id", async () => {
      const w = new Worker();
      const badBody = Buffer.concat([u32(70), Buffer.alloc(12)]);
      const bad = await w.send(70, Buffer.concat([Buffer.from([1]), u32(badBody.length), badBody]));
      expect([bad.code, bad.outcome, bad.dropped]).toEqual([-1, 3, 0]);
      const good = await w.exec({ id: 71, cwd: tempDir(), argv: ["/bin/true"] });
      expect([good.code, good.outcome]).toEqual([0, 0]);
    });

    it("accepts the exact argv and independent environment boundaries", async () => {
      const w = new Worker();
      const cwd = tempDir();
      const r = await w.exec({
        id: 72, cwd, argv: ["/bin/true", ...Array.from({ length: 255 }, () => "x")],
        set: Array.from({ length: 64 }, (_, i) => `PFX_SET_${i}=`),
        unset: Array.from({ length: 64 }, (_, i) => `PFX_UNSET_${i}`),
      });
      expect([r.code, r.outcome]).toEqual([0, 0]);
      const requests: Request[] = [
        { id: 73, cwd, argv: [] },
        { id: 74, cwd, argv: ["/bin/true", ...Array.from({ length: 256 }, () => "x")] },
        { id: 75, cwd, argv: ["/bin/true"], set: Array.from({ length: 65 }, (_, i) => `PFX_${i}=x`) },
        { id: 76, cwd, argv: ["/bin/true"], unset: Array.from({ length: 65 }, (_, i) => `PFX_${i}`) },
        { id: 77, cwd, argv: ["/bin/true"], set: ["=bad"] },
      ];
      for (const request of requests) {
        const invalid = await w.exec(request);
        expect([invalid.code, invalid.outcome]).toEqual([-1, 3]);
      }
    });

    it("reports Unix signal exit codes as 128 plus signal", async () => {
      const r = await new Worker().exec({ id: 78, cwd: tempDir(), argv: [process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"] });
      expect([r.code, r.outcome]).toEqual([143, 0]);
    });

    it("treats oversized, undersized, truncated and unknown frames as fatal", () => {
      const frames = [
        Buffer.concat([Buffer.from([1]), u32(65537)]),
        Buffer.concat([Buffer.from([1]), u32(15)]),
        Buffer.concat([Buffer.from([1]), u32(16), Buffer.alloc(5)]),
        Buffer.from([2, 1, 2]),
        Buffer.from([255]),
      ];
      for (const input of frames) {
        const r = spawnSync(bin, ["--exec-worker"], { input, timeout: 3000 });
        expect(r.status, input.toString("hex")).toBe(1);
        expect(r.stdout.toString("ascii")).toBe("PFX2");
      }
    });

    it("times out and kills a process group", async () => {
      const w = new Worker();
      const r = await w.exec({ id: 80, cwd: tempDir(), argv: [process.execPath, "-e", "setTimeout(()=>{},10000)"], timeout: 100 });
      expect(r.pids).toHaveLength(1);
      expect([r.code, r.outcome]).toEqual([137, 1]);
    });

    it("multiplexes jobs and cancellation kills only the selected tree", async () => {
      const cwd = tempDir();
      const marker = path.join(cwd, "descendant-survived");
      const w = new Worker();
      const grandchild = `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'bad'),800)`;
      const script = `const {spawn}=require('child_process');spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});setTimeout(()=>{},10000)`;
      let cancel!: () => void;
      const seenPid = new Promise<void>((resolve) => { cancel = resolve; });
      const slow = w.exec({ id: 90, cwd, argv: [process.execPath, "-e", script] }, cancel);
      const fast = w.exec({ id: 91, cwd, argv: [process.execPath, "-e", "setTimeout(()=>process.stdout.write('ok'),40)"] });
      await seenPid;
      await delay(100);
      w.cancel(90);
      const [a, b] = await Promise.all([slow, fast]);
      expect([a.code, a.outcome]).toEqual([137, 2]);
      expect([b.code, b.outcome, output(b)]).toEqual([0, 0, "ok"]);
      await delay(900);
      expect(fs.existsSync(marker)).toBe(false);
    }, 5000);

    it("kills active process groups on clean stdin EOF", async () => {
      const cwd = tempDir();
      const marker = path.join(cwd, "after-eof");
      const w = new Worker();
      let ready!: () => void;
      const seenPid = new Promise<void>((resolve) => { ready = resolve; });
      const slow = w.exec({ id: 92, cwd, argv: [process.execPath, "-e", `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'bad'),800)`] }, ready);
      // The worker exits without sending EXIT on EOF. Consume that rejection.
      const settled = slow.catch(() => undefined);
      await seenPid;
      await delay(100);
      await w.close();
      await settled;
      await delay(850);
      expect(fs.existsSync(marker)).toBe(false);
    }, 5000);

    it("integrates with NativeExecForwarder through PI_FABRIC_EXEC_BIN", async () => {
      const old = process.env.PI_FABRIC_EXEC_BIN;
      const oldBashEnv = process.env.BASH_ENV;
      process.env.PI_FABRIC_EXEC_BIN = bin;
      delete process.env.BASH_ENV;
      const pool = new NativeExecForwarderPool();
      try {
        expect(resolveNativeExecBinary()).toBe(path.resolve(bin));
        const chunks: Buffer[] = [];
        const result = await pool.exec({ cwd: tempDir(), argv: [process.execPath, "-e", "process.stdout.write('forwarded')"], onData: (chunk) => chunks.push(chunk) });
        expect(result).toEqual({ status: "done", exitCode: 0 });
        expect(Buffer.concat(chunks).toString()).toBe("forwarded");
      } finally {
        pool.dispose();
        if (old === undefined) delete process.env.PI_FABRIC_EXEC_BIN; else process.env.PI_FABRIC_EXEC_BIN = old;
        if (oldBashEnv === undefined) delete process.env.BASH_ENV; else process.env.BASH_ENV = oldBashEnv;
      }
    });
  });

  describe("Blood PFU2 native proxy", () => {
    it("forwards isolated invocations to the Node CLI", () => {
      const dist = path.join(tempDir(), "dist");
      fs.mkdirSync(path.join(dist, "cli"), { recursive: true });
      fs.writeFileSync(path.join(dist, "cli", "index.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))\n");
      const r = spawnSync(bin, ["--isolated", "--offline"], {
        env: { ...process.env, PI_FABRIC_NODE: process.execPath, PI_FABRIC_DIST_DIR: dist, PI_FABRIC_NATIVE_ALLOW_NON_TTY: "1" },
        encoding: "utf8", timeout: 3000,
      });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual(["--isolated", "--offline"]);
    });

    it("authenticates and sends a sanitized window identity to a mock host", async () => {
      const dir = tempDir();
      const dist = path.join(dir, "dist");
      const rt = path.join(dir, "rt");
      const agent = path.join(dir, "agent");
      fs.mkdirSync(path.join(dist, "cli", "host"), { recursive: true });
      fs.mkdirSync(rt);
      fs.mkdirSync(agent);
      fs.writeFileSync(path.join(dist, "cli", "host", "build-hash.txt"), "deadbeef1234\n");
      const socketPath = path.join(rt, "h.sock");
      const token = "a".repeat(64);
      const seen: ClientToHostMessage[] = [];
      const peers = new Set<net.Socket>();
      const server = net.createServer((socket) => {
        peers.add(socket);
        socket.on("close", () => peers.delete(socket));
        let prefix = Buffer.alloc(0);
        let magicDone = false;
        const decoder = createBinaryClientFrameDecoder();
        socket.on("data", (chunk: Buffer) => {
          let data = chunk;
          if (!magicDone) {
            prefix = Buffer.concat([prefix, data]);
            if (prefix.length < 4) return;
            expect(prefix.subarray(0, 4).toString()).toBe("PFU2");
            magicDone = true;
            data = prefix.subarray(4);
          }
          for (const message of decoder.push(data)) {
            seen.push(message);
            if (message.type === "auth") socket.write(encodeBinaryHostMessage({ type: "auth_ok", pid: process.pid, buildHash: "", startedAt: 0 }));
            if (message.type === "attach") socket.end(encodeBinaryHostMessage({ type: "exit", code: 17, stderr: "probe" }));
          }
        });
      });
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
      cleanup.push(async () => {
        for (const peer of peers) peer.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      fs.writeFileSync(path.join(rt, "owner.env"), `v=1\npid=${process.pid}\ntoken=${token}\nsocket=${socketPath}\nshard=0\nwindows=0\nmax_windows=2\n`);
      const child = spawn(bin, ["--offline"], {
        cwd: dir,
        env: {
          ...process.env, PI_FABRIC_DIST_DIR: dist, PI_FABRIC_UI_HOST_DIR: rt,
          PI_CODING_AGENT_DIR: agent, PI_FABRIC_NATIVE_ALLOW_NON_TTY: "1",
          PI_FABRIC_WINDOW_ENV: "MY_MUX_*,PI_*", MY_MUX_PANE_ID: "x\u0001y", TERM: "xterm-test",
        },
      });
      let stderr = "";
      child.stdout.resume();
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("PFU2 mock host timed out")); }, 5000);
        child.once("exit", (status) => { clearTimeout(timer); resolve(status); });
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
      });
      expect(code).toBe(17);
      expect(stderr).toBe("probe\n");
      expect(seen[0]).toMatchObject({ type: "auth", protocolVersion: 2, token });
      expect(seen[1]).toMatchObject({
        type: "attach", argv: ["--offline"], cwd: dir,
        windowIdentity: { envNames: ["MY_MUX_*"], env: { TERM: "xterm-test", MY_MUX_PANE_ID: "xy" }, argv: [] },
      });
    }, 7000);
  });


  it("prefers the opt-in Blood executable and falls back to Rust", () => {
    const target = `${process.platform}-${process.arch}`;
    const dir = path.resolve("dist/bin");
    const blood = path.join(dir, `pi-fabric-native-blood-${target}`);
    const rust = path.join(dir, `pi-fabric-native-${target}`);
    const env = { ...process.env };
    const existing = fs.existsSync(blood) ? fs.readFileSync(blood) : undefined;
    const mode = fs.existsSync(blood) ? fs.statSync(blood).mode : undefined;
    try {
      fs.accessSync(rust, fs.constants.X_OK);
      delete process.env.PI_FABRIC_EXEC_BIN;
      delete process.env.PI_FABRIC_NATIVE_BIN;
      process.env.PI_FABRIC_NATIVE_BACKEND = "rust";
      expect(resolveNativeExecBinary()).toBe(rust);
      fs.writeFileSync(blood, "test", { mode: 0o755 });
      fs.chmodSync(blood, 0o755);
      process.env.PI_FABRIC_NATIVE_BACKEND = "blood";
      expect(resolveNativeExecBinary()).toBe(blood);
      fs.rmSync(blood);
      process.env.PI_FABRIC_NATIVE_BACKEND = "rust";
      expect(resolveNativeExecBinary()).toBe(rust);
      process.env.PI_FABRIC_NATIVE_BACKEND = "blood";
      expect(resolveNativeExecBinary()).toBe(rust);
    } finally {
      if (existing) { fs.writeFileSync(blood, existing); fs.chmodSync(blood, mode!); } else fs.rmSync(blood, { force: true });
      for (const key of ["PI_FABRIC_EXEC_BIN", "PI_FABRIC_NATIVE_BIN", "PI_FABRIC_NATIVE_BACKEND"]) {
        if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
      }
    }
  });

});
