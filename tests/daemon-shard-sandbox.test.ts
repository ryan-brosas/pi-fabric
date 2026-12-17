import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DetectedOsSandbox } from "../src/agents/os-sandbox.js";
import { resetVerifySandboxProbeCache } from "../src/agents/verify-security.js";

let detectOverride: DetectedOsSandbox | null | undefined;

vi.mock("../src/agents/os-sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agents/os-sandbox.js")>();
  return {
    ...actual,
    detectOsSandbox: (...args: Parameters<typeof actual.detectOsSandbox>) => {
      if (detectOverride === undefined) return actual.detectOsSandbox(...args);
      return detectOverride ?? undefined;
    },
  };
});

const { createDaemonExecutionEnv, SandboxedNodeExecutionEnv } = await import("../src/daemon/sandbox-env.js");

const BWRAP: DetectedOsSandbox = { backend: "bwrap", binary: "/usr/bin/bwrap" };
const SEATBELT: DetectedOsSandbox = { backend: "sandbox-exec", binary: "/usr/bin/sandbox-exec" };
const okProbe = () => ({ ok: true });

const tempDirs: string[] = [];
const mkTmp = (root: string, prefix: string): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(root, prefix)));
  tempDirs.push(dir);
  return dir;
};

const okResult = { ok: true as const, value: { exitCode: 0, stdout: "", stderr: "", output: "" } };

beforeEach(() => {
  detectOverride = undefined;
  resetVerifySandboxProbeCache();
  process.env.SECRET_TOKEN = "super-secret-value";
  process.env.SAFE_VAR_NOT_ALLOWLISTED = "nope";
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SECRET_TOKEN;
  delete process.env.SAFE_VAR_NOT_ALLOWLISTED;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const spyExec = () => vi.spyOn(NodeExecutionEnv.prototype, "exec").mockResolvedValue(okResult as never);

const lastCall = (spy: ReturnType<typeof spyExec>) => {
  const call = spy.mock.calls.at(-1)!;
  return {
    command: call[0] as readonly string[] | string,
    options: call[1] as { cwd?: string; env?: Record<string, string>; inheritEnv?: boolean; timeout?: number } | undefined,
  };
};

describe("createDaemonExecutionEnv", () => {
  it("returns a plain NodeExecutionEnv for off and undefined modes", () => {
    for (const mode of [undefined, "off"] as const) {
      const env = createDaemonExecutionEnv({ cwd: "/tmp", mode });
      expect(env).toBeInstanceOf(NodeExecutionEnv);
      expect(env).not.toBeInstanceOf(SandboxedNodeExecutionEnv);
    }
  });

  it("fails closed when an explicit backend fails its probe", () => {
    detectOverride = BWRAP;
    expect(() =>
      createDaemonExecutionEnv({ cwd: "/tmp", mode: "bwrap", probe: () => ({ ok: false, reason: "no userns" }) }),
    ).toThrow(/failed live probe.*no userns/);
  });

  it("fails closed when an explicit backend binary is missing", () => {
    detectOverride = undefined;
    if (process.platform !== "linux") return;
    expect(() => createDaemonExecutionEnv({ cwd: "/tmp", mode: "sandbox-exec", probe: okProbe })).toThrow();
  });

  it("auto degrades to env-only (still stripping env) when probe fails", async () => {
    detectOverride = BWRAP;
    const env = createDaemonExecutionEnv({ cwd: "/tmp", mode: "auto", probe: () => ({ ok: false, reason: "denied" }) });
    expect(env).toBeInstanceOf(SandboxedNodeExecutionEnv);
    expect((env as InstanceType<typeof SandboxedNodeExecutionEnv>).sandbox.applied).toBe("env-only");
    const spy = spyExec();
    await env.exec("echo hi", { env: { FOO: "bar" } }, BACKGROUND_CONTEXT);
    const { command, options } = lastCall(spy);
    expect(command).toBe("echo hi");
    expect(options?.inheritEnv).toBe(false);
    expect(options?.env?.SECRET_TOKEN).toBeUndefined();
    expect(options?.env?.FOO).toBe("bar");
  });

  it("auto degrades to env-only when no sandbox binary exists", () => {
    detectOverride = null;
    const env = createDaemonExecutionEnv({ cwd: "/tmp", mode: "auto", probe: okProbe });
    expect((env as InstanceType<typeof SandboxedNodeExecutionEnv>).sandbox.applied).toBe("env-only");
  });
});

describe("SandboxedNodeExecutionEnv argv and env", () => {
  it("wraps string commands in bwrap with tmpfs dirs, network unshare and stripped env", async () => {
    detectOverride = BWRAP;
    const cwd = mkTmp(os.tmpdir(), "daemon-sbx-");
    const env = createDaemonExecutionEnv({ cwd, mode: "bwrap", probe: okProbe });
    const spy = spyExec();
    await env.exec("echo hello", { env: { SECRET_TOKEN: "leak", KEEP_ME: "1" }, timeout: 5 }, BACKGROUND_CONTEXT);
    const { command, options } = lastCall(spy);
    const argv = command as string[];
    expect(argv[0]).toBe("/usr/bin/bwrap");
    expect(argv.slice(-3)).toEqual([expect.stringMatching(/\/bin\/(?:ba)?sh$/), "-c", "echo hello"]);
    const tmpIdx = argv.findIndex((arg, i) => arg === "--tmpfs" && argv[i + 1] === "/tmp");
    expect(tmpIdx).toBeGreaterThan(-1);
    expect(argv.slice(tmpIdx + 2, tmpIdx + 12)).toEqual([
      "--dir", "/tmp/.pi-verify-home",
      "--dir", "/tmp/.pi-verify-cache/bun",
      "--dir", "/tmp/.pi-verify-cache/npm",
      "--dir", "/tmp/.pi-verify-cache/xdg",
      "--dir", "/tmp/.pi-verify-cache/uv",
    ]);
    expect(argv).toContain("--unshare-net");
    const bindIdx = argv.findIndex((arg, i) => arg === "--bind" && argv[i + 1] === cwd);
    expect(bindIdx).toBeGreaterThan(-1);
    expect(argv.slice(argv.indexOf("--chdir"), argv.indexOf("--chdir") + 3)).toEqual(["--chdir", cwd, "--"]);
    // Default denied read roots are merged in when they exist on this host.
    const sshDir = path.join(os.homedir(), ".ssh");
    if (fs.existsSync(sshDir)) expect(argv).toContain(sshDir);
    expect(options?.cwd).toBe(cwd);
    expect(options?.inheritEnv).toBe(false);
    expect(options?.timeout).toBe(5);
    expect(options?.env?.SECRET_TOKEN).toBeUndefined();
    expect(options?.env?.SAFE_VAR_NOT_ALLOWLISTED).toBeUndefined();
    expect(options?.env?.KEEP_ME).toBe("1");
    expect(options?.env?.HOME).toBe("/tmp/.pi-verify-home");
  });

  it("appends array commands directly after the prefix", async () => {
    detectOverride = BWRAP;
    const cwd = mkTmp(os.tmpdir(), "daemon-sbx-");
    const env = createDaemonExecutionEnv({ cwd, mode: "bwrap", probe: okProbe, allowNetwork: true });
    const spy = spyExec();
    await env.exec(["git", "status", "--short"], undefined, BACKGROUND_CONTEXT);
    const argv = lastCall(spy).command as string[];
    expect(argv.slice(-4)).toEqual(["--", "git", "status", "--short"]);
    expect(argv).not.toContain("-c");
    expect(argv).not.toContain("--unshare-net");
  });

  it("adds worktree git gitdir/commondir as ro binds", async () => {
    detectOverride = BWRAP;
    const base = mkTmp(os.tmpdir(), "daemon-sbx-git-");
    const common = path.join(base, "main", ".git");
    const gitdir = path.join(common, "worktrees", "wt");
    fs.mkdirSync(gitdir, { recursive: true });
    fs.writeFileSync(path.join(gitdir, "commondir"), "../..\n");
    const cwd = path.join(base, "wt");
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, ".git"), `gitdir: ${gitdir}\n`);
    const env = createDaemonExecutionEnv({ cwd, mode: "bwrap", probe: okProbe });
    const spy = spyExec();
    await env.exec("git status", undefined, BACKGROUND_CONTEXT);
    const argv = lastCall(spy).command as string[];
    for (const ro of [common, gitdir]) {
      const idx = argv.findIndex((arg, i) => arg === "--ro-bind" && argv[i + 1] === ro && argv[i + 2] === ro);
      expect(idx, `ro-bind for ${ro}`).toBeGreaterThan(-1);
    }
  });

  it("keeps a /tmp cwd visible read-only when the policy is readOnly", async () => {
    detectOverride = BWRAP;
    const cwd = mkTmp("/tmp", "daemon-sbx-ro-");
    const env = createDaemonExecutionEnv({ cwd, mode: "bwrap", probe: okProbe, writePolicy: { readOnly: true, writableRoots: [cwd] } });
    const spy = spyExec();
    await env.exec("ls", undefined, BACKGROUND_CONTEXT);
    const argv = lastCall(spy).command as string[];
    expect(argv.some((arg, i) => arg === "--bind" && argv[i + 1] === cwd)).toBe(false);
    const tmpIdx = argv.indexOf("--tmpfs");
    const roIdx = argv.findIndex((arg, i) => arg === "--ro-bind" && argv[i + 1] === cwd && argv[i + 2] === cwd);
    expect(roIdx).toBeGreaterThan(tmpIdx);
  });

  it("never binds the host /tmp over the private tmpfs when cwd is /tmp", async () => {
    detectOverride = BWRAP;
    for (const writePolicy of [undefined, { readOnly: true }] as const) {
      const env = createDaemonExecutionEnv({ cwd: "/tmp", mode: "bwrap", probe: okProbe, ...(writePolicy ? { writePolicy } : {}) });
      const spy = spyExec();
      await env.exec("ls", undefined, BACKGROUND_CONTEXT);
      const argv = lastCall(spy).command as string[];
      expect(argv.some((arg, i) => (arg === "--bind" || arg === "--ro-bind") && argv[i + 1] === "/tmp")).toBe(false);
      expect(argv.some((arg, i) => arg === "--tmpfs" && argv[i + 1] === "/tmp")).toBe(true);
    }
  });

  it("resolves relative writable roots against the exec cwd", async () => {
    detectOverride = BWRAP;
    const cwd = mkTmp(os.tmpdir(), "daemon-sbx-rel-");
    fs.mkdirSync(path.join(cwd, "sub"));
    const env = createDaemonExecutionEnv({ cwd, mode: "bwrap", probe: okProbe, writePolicy: { writableRoots: ["sub"] } });
    const spy = spyExec();
    await env.exec("ls", undefined, BACKGROUND_CONTEXT);
    const argv = lastCall(spy).command as string[];
    const sub = path.join(cwd, "sub");
    expect(argv.some((arg, i) => arg === "--bind" && argv[i + 1] === sub && argv[i + 2] === sub)).toBe(true);
  });

  it("honors per-exec cwd, extra writable roots and extra denied read roots", async () => {
    detectOverride = BWRAP;
    const cwd = mkTmp(os.tmpdir(), "daemon-sbx-");
    const sub = path.join(cwd, "sub");
    fs.mkdirSync(sub);
    const extra = mkTmp(os.tmpdir(), "daemon-sbx-extra-");
    const denied = mkTmp(os.tmpdir(), "daemon-sbx-denied-");
    const env = createDaemonExecutionEnv({
      cwd,
      mode: "bwrap",
      probe: okProbe,
      writePolicy: { readOnly: false, writableRoots: [extra], deniedReadRoots: [denied] },
    });
    const spy = spyExec();
    await env.exec("pwd", { cwd: "sub" }, BACKGROUND_CONTEXT);
    const { command, options } = lastCall(spy);
    const argv = command as string[];
    expect(options?.cwd).toBe(sub);
    // Explicit writableRoots are exact: neither the cwd nor the per-exec cwd is added.
    expect(argv.some((arg, i) => arg === "--bind" && argv[i + 1] === extra)).toBe(true);
    for (const notWritable of [cwd, sub]) {
      expect(argv.some((arg, i) => arg === "--bind" && argv[i + 1] === notWritable)).toBe(false);
    }
    // Without an explicit list the exec cwd is the sole writable root.
    const defaulted = createDaemonExecutionEnv({ cwd, mode: "bwrap", probe: okProbe });
    await defaulted.exec("pwd", { cwd: "sub" }, BACKGROUND_CONTEXT);
    const defaultedArgv = lastCall(spy).command as string[];
    expect(defaultedArgv.some((arg, i) => arg === "--bind" && defaultedArgv[i + 1] === sub)).toBe(true);
    expect(defaultedArgv.some((arg, i) => arg === "--bind" && defaultedArgv[i + 1] === cwd)).toBe(false);
    expect(argv.some((arg, i) => arg === "--tmpfs" && argv[i + 1] === denied)).toBe(true);
  });

  it("builds a seatbelt profile for sandbox-exec and passes cwd through spawn options", async () => {
    detectOverride = SEATBELT;
    const cwd = mkTmp(os.tmpdir(), "daemon-sbx-");
    const env = createDaemonExecutionEnv({ cwd, mode: "sandbox-exec", probe: okProbe });
    const spy = spyExec();
    await env.exec("echo hi", undefined, BACKGROUND_CONTEXT);
    const { command, options } = lastCall(spy);
    const argv = command as string[];
    expect(argv[0]).toBe("/usr/bin/sandbox-exec");
    expect(argv[1]).toBe("-p");
    expect(argv[2]).toContain(`(allow file-write* (subpath "${cwd}"))`);
    expect(argv[2]).toContain("(deny network*)");
    expect(argv).not.toContain("--chdir");
    expect(argv).not.toContain("--");
    expect(argv.slice(-2)).toEqual(["-c", "echo hi"]);
    expect(options?.cwd).toBe(cwd);
    expect(options?.inheritEnv).toBe(false);
    expect(options?.env?.SECRET_TOKEN).toBeUndefined();
  });

  it("forwards allowlisted env vars but never a secret-named extra", async () => {
    detectOverride = BWRAP;
    const env = createDaemonExecutionEnv({
      cwd: os.tmpdir(),
      mode: "bwrap",
      probe: okProbe,
      envAllowlist: ["SAFE_VAR_NOT_ALLOWLISTED"],
    });
    const spy = spyExec();
    await env.exec("true", { env: { MY_API_KEY: "x" }, inheritEnv: true }, BACKGROUND_CONTEXT);
    const { options } = lastCall(spy);
    expect(options?.inheritEnv).toBe(false);
    expect(options?.env?.SAFE_VAR_NOT_ALLOWLISTED).toBe("nope");
    expect(options?.env?.MY_API_KEY).toBeUndefined();
    expect(options?.env?.SECRET_TOKEN).toBeUndefined();
  });
});

const run = async (
  env: ReturnType<typeof createDaemonExecutionEnv>,
  command: string,
  options: { inheritEnv?: boolean } = {},
): Promise<{ exitCode: number; output: string }> => {
  let output = "";
  const result = await env.exec(
    command,
    { ...options, onOutput: (text) => { output += text; } },
    BACKGROUND_CONTEXT,
  );
  if (!result.ok) throw result.error;
  return { exitCode: result.value.exitCode, output };
};

const liveBwrap = (() => {
  try {
    const result = createDaemonExecutionEnv({ cwd: os.tmpdir(), mode: "bwrap" });
    return (result as InstanceType<typeof SandboxedNodeExecutionEnv>).sandbox.applied === "bwrap"
      ? { ok: true as const }
      : { ok: false as const, reason: "bwrap did not apply" };
  } catch (error) {
    return { ok: false as const, reason: error instanceof Error ? error.message : String(error) };
  }
})();

describe.skipIf(!liveBwrap.ok)(
  `live bwrap sandbox${liveBwrap.ok ? "" : ` (skipped: bwrap unavailable on this host: ${liveBwrap.reason})`}`,
  () => {
    const outsideRoot = fs.existsSync("/var/tmp") ? "/var/tmp" : os.homedir();

    it("allows writes inside cwd, blocks writes outside, and hides secret env vars", async () => {
      const cwd = mkTmp(os.tmpdir(), "daemon-sbx-live-");
      const outside = mkTmp(outsideRoot, "daemon-sbx-outside-");
      const env = createDaemonExecutionEnv({ cwd, mode: "bwrap" });

      const inside = await run(env, "echo inside > inside.txt && cat inside.txt");
      expect(inside).toEqual({ exitCode: 0, output: "inside\n" });
      expect(fs.readFileSync(path.join(cwd, "inside.txt"), "utf8")).toBe("inside\n");

      const out = await run(env, `echo nope > ${outside}/out.txt`);
      expect(out.exitCode).not.toBe(0);
      expect(fs.existsSync(path.join(outside, "out.txt"))).toBe(false);

      const secret = await run(env, 'printf "[%s]" "${SECRET_TOKEN-}"', { inheritEnv: true });
      expect(secret).toEqual({ exitCode: 0, output: "[]" });
    });

    it("limits writes to explicit writableRoots instead of also opening the cwd", async () => {
      const cwd = mkTmp(os.tmpdir(), "daemon-sbx-live-roots-");
      const sub = path.join(cwd, "sub");
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(cwd, "seed.txt"), "seed");
      const env = createDaemonExecutionEnv({ cwd, mode: "bwrap", writePolicy: { writableRoots: [sub] } });

      // The cwd is under /tmp but not writable: it must stay visible (read-only) and the root must stay writable.
      expect(await run(env, "cat seed.txt")).toEqual({ exitCode: 0, output: "seed" });
      expect((await run(env, "echo ok > sub/in.txt && cat sub/in.txt")).output).toBe("ok\n");
      expect(fs.readFileSync(path.join(sub, "in.txt"), "utf8")).toBe("ok\n");
      expect((await run(env, "echo no > parent.txt")).exitCode).not.toBe(0);
      expect(fs.existsSync(path.join(cwd, "parent.txt"))).toBe(false);

      // An empty explicit list means nothing is writable (not "the cwd").
      const none = createDaemonExecutionEnv({ cwd, mode: "bwrap", writePolicy: { writableRoots: [] } });
      expect((await run(none, "echo no > none.txt")).exitCode).not.toBe(0);
      expect(fs.existsSync(path.join(cwd, "none.txt"))).toBe(false);
    });

    it("blocks writes inside cwd when the policy is readOnly while reads still work", async () => {
      const cwd = mkTmp(os.tmpdir(), "daemon-sbx-live-ro-");
      fs.writeFileSync(path.join(cwd, "seed.txt"), "seed");
      const env = createDaemonExecutionEnv({ cwd, mode: "bwrap", writePolicy: { readOnly: true, writableRoots: [] } });
      expect(await run(env, "cat seed.txt")).toEqual({ exitCode: 0, output: "seed" });
      expect((await run(env, "echo x > new.txt")).exitCode).not.toBe(0);
      expect(fs.existsSync(path.join(cwd, "new.txt"))).toBe(false);
    });
  },
);
