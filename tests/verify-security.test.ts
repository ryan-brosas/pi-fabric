import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildOsSandboxPrefix } from "../src/agents/os-sandbox.js";
import {
  DEFAULT_PROTECTED_ORACLE_PATTERNS,
  buildVerifyEnv,
  captureOracleBaseline,
  defaultDeniedVerifyReadRoots,
  detectOracleTampering,
  executeVerifyProcess,
  isProtectedOraclePath,
  resetVerifySandboxProbeCache,
  resolveVerifySandbox,
  resolveWorktreeGitRoBinds,
} from "../src/agents/verify-security.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const runGit = (cwd: string, args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const initGitRepo = (cwd: string): string => {
  runGit(cwd, ["init"]);
  runGit(cwd, ["config", "user.email", "test@example.com"]);
  runGit(cwd, ["config", "user.name", "Verify Test"]);
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "tests"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "src", "app.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(cwd, "tests", "app.test.ts"), "export const ok = true;\n");
  runGit(cwd, ["add", "."]);
  runGit(cwd, ["commit", "-m", "initial"]);
  return runGit(cwd, ["rev-parse", "HEAD"]);
};

const hasLiveBwrap = (() => {
  try {
    return resolveVerifySandbox("auto").applied === "bwrap";
  } catch {
    return false;
  }
})();

afterEach(() => {
  resetVerifySandboxProbeCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildVerifyEnv", () => {
  it("strips secret variables by default and preserves safe POSIX and Windows variables case-insensitively", () => {
    const env = buildVerifyEnv({
      Path: "/usr/bin",
      SystemRoot: "C:\\Windows",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      Pathext: ".EXE;.BAT",
      WINDIR: "C:\\Windows",
      OS: "Windows_NT",
      Temp: "C:\\Temp",
      tmp: "C:\\Temp",
      UserProfile: "C:\\Users\\alice",
      AppData: "C:\\Users\\alice\\AppData\\Roaming",
      LocalAppData: "C:\\Users\\alice\\AppData\\Local",
      HomeDrive: "C:",
      HomePath: "\\Users\\alice",
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      ProgramData: "C:\\ProgramData",
      NUMBER_OF_PROCESSORS: "8",
      PROCESSOR_ARCHITECTURE: "AMD64",
      HOME: "/home/alice",
      XDG_CONFIG_HOME: "/home/alice/.config",
      BUN_INSTALL_CACHE_DIR: "/home/alice/.bun/install/cache",
      XDG_API_KEY: "should-strip-secret-xdg",
      NODE_ENV: "test",
      OPENAI_API_KEY: "sk-proj-secret",
      MY_SECRET: "secret-val",
      AUTH_TOKEN: "tok-val",
      DB_PASSWORD: "pw",
      SERVICE_CREDENTIAL: "cred",
      AWS_ACCESS_KEY_ID: "AKIA123",
      GITHUB_TOKEN: "ghp_123",
      GH_TOKEN: "ghp_456",
      PI_FABRIC_SCOPE: "root",
      UNRELATED_VAR: "nope",
    });

    expect(env.Path).toBe("/usr/bin");
    expect(env.SystemRoot).toBe("C:\\Windows");
    expect(env["ProgramFiles(x86)"]).toBe("C:\\Program Files (x86)");
    expect(env.HOME).toBe("/home/alice");
    expect(env.XDG_CONFIG_HOME).toBe("/home/alice/.config");
    expect(env.BUN_INSTALL_CACHE_DIR).toBe("/home/alice/.bun/install/cache");
    expect(env.NODE_ENV).toBe("test");

    expect(env.XDG_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.MY_SECRET).toBeUndefined();
    expect(env.AUTH_TOKEN).toBeUndefined();
    expect(env.DB_PASSWORD).toBeUndefined();
    expect(env.SERVICE_CREDENTIAL).toBeUndefined();
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.PI_FABRIC_SCOPE).toBeUndefined();
    expect(env.UNRELATED_VAR).toBeUndefined();
  });

  it("only forwards proxy variables when allowNetwork is true and validates explicit allowlist entries", () => {
    const base = {
      PATH: "/usr/bin",
      http_proxy: "http://127.0.0.1:8080",
      HTTPS_PROXY: "http://127.0.0.1:8443",
      NO_PROXY: "localhost",
      ALL_PROXY: "socks5://127.0.0.1:1080",
      Custom_Var: "allowed-value",
      CUSTOM_SECRET_TOKEN: "explicit-opt-in",
      BAD_VAR: "should-not-match-wildcard",
    };

    const isolated = buildVerifyEnv(base, {
      allowNetwork: false,
      allowlist: ["custom_var", "CUSTOM_SECRET_TOKEN", "*", "BAD_*", "FOO=BAR"],
    });
    expect(isolated.http_proxy).toBeUndefined();
    expect(isolated.HTTPS_PROXY).toBeUndefined();
    expect(isolated.NO_PROXY).toBeUndefined();
    expect(isolated.ALL_PROXY).toBeUndefined();
    expect(isolated.Custom_Var).toBe("allowed-value");
    expect(isolated.CUSTOM_SECRET_TOKEN).toBe("explicit-opt-in");
    expect(isolated.BAD_VAR).toBeUndefined();

    const networked = buildVerifyEnv(base, { allowNetwork: true });
    expect(networked.http_proxy).toBe("http://127.0.0.1:8080");
    expect(networked.HTTPS_PROXY).toBe("http://127.0.0.1:8443");
    expect(networked.NO_PROXY).toBe("localhost");
    expect(networked.ALL_PROXY).toBe("socks5://127.0.0.1:1080");
  });

  it("injects ephemeral bwrap /tmp cache and temp defaults without clobbering explicit allowlist overrides or leaking secrets", () => {
    const base = {
      PATH: "/usr/bin",
      HOME: "/home/alice",
      TMPDIR: "/var/tmp/alice",
      Temp: "/var/tmp/alice-temp",
      BUN_INSTALL_CACHE_DIR: "/home/alice/.bun/install/cache",
      npm_config_cache: "/home/alice/.npm",
      XDG_CACHE_HOME: "/home/alice/.cache",
      UV_CACHE_DIR: "/home/alice/.cache/uv",
      OPENAI_API_KEY: "sk-proj-secret",
      GITHUB_TOKEN: "ghp_secret",
    };

    const bwrapDefault = buildVerifyEnv(base, { sandbox: "bwrap" });
    expect(bwrapDefault.HOME).toBe("/tmp/.pi-verify-home");
    expect(bwrapDefault.TMPDIR).toBe("/tmp");
    expect(bwrapDefault.TMP).toBe("/tmp");
    expect(bwrapDefault.TEMP).toBe("/tmp");
    expect(bwrapDefault.Temp).toBeUndefined();
    expect(bwrapDefault.BUN_INSTALL_CACHE_DIR).toBe("/tmp/.pi-verify-cache/bun");
    expect(bwrapDefault.npm_config_cache).toBe("/tmp/.pi-verify-cache/npm");
    expect(bwrapDefault.XDG_CACHE_HOME).toBe("/tmp/.pi-verify-cache/xdg");
    expect(bwrapDefault.UV_CACHE_DIR).toBe("/tmp/.pi-verify-cache/uv");
    expect(bwrapDefault.OPENAI_API_KEY).toBeUndefined();
    expect(bwrapDefault.GITHUB_TOKEN).toBeUndefined();

    const bwrapWithOverrides = buildVerifyEnv(base, {
      sandbox: "bwrap",
      allowlist: ["BUN_INSTALL_CACHE_DIR", "npm_config_cache", "TMPDIR", "MISSING_VAR"],
    });
    expect(bwrapWithOverrides.BUN_INSTALL_CACHE_DIR).toBe("/home/alice/.bun/install/cache");
    expect(bwrapWithOverrides.npm_config_cache).toBe("/home/alice/.npm");
    expect(bwrapWithOverrides.TMPDIR).toBe("/var/tmp/alice");
    expect(bwrapWithOverrides.TMP).toBe("/tmp");
    expect(bwrapWithOverrides.TEMP).toBe("/tmp");
    expect(bwrapWithOverrides.HOME).toBe("/tmp/.pi-verify-home");
    expect(bwrapWithOverrides.XDG_CACHE_HOME).toBe("/tmp/.pi-verify-cache/xdg");
    expect(bwrapWithOverrides.UV_CACHE_DIR).toBe("/tmp/.pi-verify-cache/uv");
    expect(bwrapWithOverrides.OPENAI_API_KEY).toBeUndefined();

    const bwrapMissingAllowlisted = buildVerifyEnv(
      { PATH: "/usr/bin" },
      { sandbox: "bwrap", allowlist: ["BUN_INSTALL_CACHE_DIR"] },
    );
    expect(bwrapMissingAllowlisted.BUN_INSTALL_CACHE_DIR).toBe("/tmp/.pi-verify-cache/bun");

    const seatbeltEnv = buildVerifyEnv(base, { sandbox: "sandbox-exec" });
    expect(seatbeltEnv.HOME).toBe("/home/alice");
    expect(seatbeltEnv.TMPDIR).toBe("/var/tmp/alice");
    expect(seatbeltEnv.BUN_INSTALL_CACHE_DIR).toBe("/home/alice/.bun/install/cache");
    expect(seatbeltEnv.npm_config_cache).toBeUndefined();

    const offEnv = buildVerifyEnv(base, { sandbox: "off" });
    expect(offEnv.HOME).toBe("/home/alice");
    expect(offEnv.BUN_INSTALL_CACHE_DIR).toBe("/home/alice/.bun/install/cache");
  });
});

describe("buildOsSandboxPrefix extensions and sandbox resolution", () => {
  it("orders bwrap mounts by normalized depth so an unnormalized writable root cannot cover a read-only .git", () => {
    const repo = makeTempDir("pi-fabric-norm-");
    const gitDir = path.join(repo, ".git");
    fs.mkdirSync(gitDir);
    fs.mkdirSync(path.join(repo, "sub"));
    const unnormalized = `${repo}/sub/..`;
    const argv = buildOsSandboxPrefix({
      backend: "bwrap",
      binary: "/usr/bin/bwrap",
      cwd: unnormalized,
      writePolicy: { readOnly: false, writableRoots: [unnormalized], shell: "unconfined", deniedReadRoots: [] },
      readOnlyBinds: [gitDir],
    });
    const writeIdx = argv.findIndex((v, i) => v === "--bind" && argv[i + 1] === repo && argv[i + 2] === repo);
    const roIdx = argv.findIndex((v, i) => v === "--ro-bind" && argv[i + 1] === gitDir);
    expect(writeIdx).toBeGreaterThan(-1);
    expect(roIdx).toBeGreaterThan(writeIdx);
    const chdirIdx = argv.indexOf("--chdir");
    expect(argv.slice(0, chdirIdx).join(" ")).not.toContain("..");
  });

  it("supports optional runDirectory, unshareNet, and readOnlyBinds on bwrap and sandbox-exec", () => {
    const dir = makeTempDir("pi-fabric-prefix-");
    const roFile = path.join(dir, "ro-file.txt");
    const missing = path.join(dir, "missing.txt");
    const secretDir = path.join(dir, "secret");
    fs.writeFileSync(roFile, "ro");
    fs.mkdirSync(secretDir);

    const bwrapArgv = buildOsSandboxPrefix({
      backend: "bwrap",
      binary: "/usr/bin/bwrap",
      cwd: dir,
      writePolicy: {
        readOnly: false,
        writableRoots: [dir],
        shell: "unconfined",
        deniedReadRoots: [secretDir],
      },
      unshareNet: true,
      readOnlyBinds: [roFile, roFile, missing],
    });

    expect(bwrapArgv).toContain("--unshare-net");
    const tmpIdx = bwrapArgv.findIndex((v, i) => v === "--tmpfs" && bwrapArgv[i + 1] === "/tmp");
    const workIdx = bwrapArgv.findIndex((v, i) => v === "--bind" && bwrapArgv[i + 1] === dir);
    const roBindMatches = bwrapArgv.filter((v, i) => v === "--ro-bind" && bwrapArgv[i + 1] === roFile);
    const roBindIdx = bwrapArgv.findIndex((v, i) => v === "--ro-bind" && bwrapArgv[i + 1] === roFile);
    const secretIdx = bwrapArgv.findIndex((v, i) => v === "--tmpfs" && bwrapArgv[i + 1] === secretDir);

    expect(tmpIdx).toBeGreaterThan(-1);
    expect(roBindMatches).toHaveLength(1);
    expect(roBindIdx).toBeGreaterThan(tmpIdx);
    expect(secretIdx).toBeGreaterThan(workIdx);
    expect(bwrapArgv.join(" ")).not.toContain(missing);

    const seatbeltArgv = buildOsSandboxPrefix({
      backend: "sandbox-exec",
      binary: "/usr/bin/sandbox-exec",
      cwd: "/project",
      writePolicy: {
        readOnly: false,
        writableRoots: ["/project"],
        shell: "unconfined",
        deniedReadRoots: ["/project/.ssh"],
      },
      unshareNet: true,
    });
    expect(seatbeltArgv[2]).toContain("(deny network*)");
    expect(seatbeltArgv[2]).not.toContain("undefined");
  });

  it("handles off, auto fallback, and explicit sandbox fail-closed checks", () => {
    expect(resolveVerifySandbox("off")).toEqual({ applied: "off" });
    expect(resolveVerifySandbox("auto", { platform: "win32" })).toEqual({
      applied: "env-only",
      reason: "no OS sandbox binary available in auto mode (platform: win32)",
    });
    expect(defaultDeniedVerifyReadRoots("/home/u")).toEqual([
      path.join("/home/u", ".ssh"),
      path.join("/home/u", ".gnupg"),
      path.join("/home/u", ".aws"),
      path.join("/home/u", ".config", "gh"),
      path.join("/home/u", ".pi", "agent", "auth.json"),
      path.join("/home/u", ".pi", "agent", "cliproxyapi.json"),
      path.join("/home/u", ".netrc"),
      path.join("/home/u", ".npmrc"),
      path.join("/home/u", ".kube"),
    ]);

    if (process.platform === "linux") {
      expect(() => resolveVerifySandbox("sandbox-exec")).toThrow();
    } else if (process.platform === "darwin") {
      expect(() => resolveVerifySandbox("bwrap")).toThrow();
    }

    if (hasLiveBwrap) {
      expect(
        resolveVerifySandbox("auto", {
          platform: "linux",
          probe: () => ({ ok: false, reason: "userns disabled" }),
        }),
      ).toEqual({ applied: "env-only", reason: "userns disabled" });

      expect(() =>
        resolveVerifySandbox("bwrap", {
          platform: "linux",
          probe: () => ({ ok: false, reason: "userns disabled" }),
        }),
      ).toThrow(/failed live probe/i);
    }
  });

  it("fails closed with exitCode 126 when explicit OS sandbox is unavailable", async () => {
    const dir = makeTempDir("pi-fabric-fail-closed-");
    const unavailableMode = process.platform === "darwin" ? "bwrap" : "sandbox-exec";
    const result = await executeVerifyProcess({
      cwd: dir,
      command: "node -e \"console.log('should not run')\"",
      sandbox: unavailableMode,
    });
    expect(result.passed).toBe(false);
    expect(result.exitCode).toBe(126);
    expect(result.durationMs).toBe(0);
    expect(result.sandbox).toBe("off");
    expect(result.sandboxDowngradeReason).toBeUndefined();
    expect(result.outputTail.length).toBeGreaterThan(0);
  });

  it("records sandboxDowngradeReason when sandbox: auto falls back without an OS sandbox binary", async () => {
    const dir = makeTempDir("pi-fabric-auto-downgrade-");
    const result = await executeVerifyProcess({
      cwd: dir,
      command: "node -e \"console.log('fallback-ok')\"",
      sandbox: "auto",
      sandboxOptions: { platform: "win32" },
    });
    expect(result.passed).toBe(true);
    expect(result.sandbox).toBe("env-only");
    expect(result.sandboxDowngradeReason).toBe(
      "no OS sandbox binary available in auto mode (platform: win32)",
    );
    expect(result.outputTail).toContain("fallback-ok");
  });
});

describe("executeVerifyProcess without OS sandbox", () => {
  it("strips secret env vars, redacts outputTail, and enforces timeout", async () => {
    const dir = makeTempDir("pi-fabric-envonly-");
    const result = await executeVerifyProcess({
      cwd: dir,
      command:
        "node -e \"console.log('key=' + (process.env.OPENAI_API_KEY || 'missing') + ' allow=' + (process.env.CUSTOM_FLAG || '') + ' Bearer top.secret.token')\"",
      sandbox: "off",
      envAllowlist: ["CUSTOM_FLAG"],
      baseEnv: {
        ...process.env,
        OPENAI_API_KEY: "sk-proj-1234567890abcdef",
        CUSTOM_FLAG: "yes",
      },
    });
    expect(result.passed).toBe(true);
    expect(result.sandbox).toBe("off");
    expect(result.sandboxDowngradeReason).toBeUndefined();
    expect(result.outputTail).toContain("key=missing");
    expect(result.outputTail).toContain("allow=yes");
    expect(result.outputTail).toContain("Bearer [redacted]");
    expect(result.outputTail).not.toContain("top.secret.token");

    const timedOut = await executeVerifyProcess({
      cwd: dir,
      command: "node -e \"setTimeout(() => {}, 5000)\"",
      sandbox: "off",
      timeoutMs: 1_000,
    });
    expect(timedOut.passed).toBe(false);
    expect(timedOut.timedOut).toBe(true);
  });
});

describe.skipIf(!hasLiveBwrap)("executeVerifyProcess live bwrap sandbox", () => {
  it("allows writing inside cwd, blocks deniedReadRoots, and isolates network under --unshare-net", async () => {
    const dir = makeTempDir("pi-fabric-bwrap-live-");
    const workDir = path.join(dir, "work");
    const fakeSsh = path.join(dir, "fake-ssh");
    fs.mkdirSync(workDir);
    fs.mkdirSync(fakeSsh);
    fs.writeFileSync(path.join(fakeSsh, "id_rsa"), "PRIVATE-KEY");

    // Start an ephemeral localhost TCP server on the host to verify --unshare-net blocks host loopback access.
    const server = net.createServer((socket) => socket.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const cmd = [
        "const fs = require('fs');",
        "const net = require('net');",
        "fs.writeFileSync('written.txt', 'ok');",
        `let sshBlocked = false; try { fs.readFileSync(${JSON.stringify(path.join(fakeSsh, "id_rsa"))}); } catch { sshBlocked = true; }`,
        `const s = net.connect(${port}, '127.0.0.1');`,
        "s.on('connect', () => { console.log('NET=open'); s.destroy(); });",
        "s.on('error', (err) => { console.log('NET=blocked:' + err.code + ' SSH_BLOCKED=' + sshBlocked + ' HAS_KEY=' + Boolean(process.env.OPENAI_API_KEY)); });",
      ].join(" ");

      const result = await executeVerifyProcess({
        cwd: workDir,
        command: `node -e ${JSON.stringify(cmd)}`,
        sandbox: "bwrap",
        allowNetwork: false,
        deniedReadRoots: [fakeSsh],
        baseEnv: {
          ...process.env,
          OPENAI_API_KEY: "sk-ant-secret1234567890",
        },
      });

      expect(result.passed).toBe(true);
      expect(result.sandbox).toBe("bwrap");
      expect(result.sandboxDowngradeReason).toBeUndefined();
      expect(fs.readFileSync(path.join(workDir, "written.txt"), "utf8")).toBe("ok");
      expect(result.outputTail).toContain("NET=blocked:");
      expect(result.outputTail).toContain("SSH_BLOCKED=true");
      expect(result.outputTail).toContain("HAS_KEY=false");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("binds gitdir and commondir read-only so git works inside /tmp worktrees under bwrap --tmpfs /tmp", async () => {
    const root = makeTempDir("pi-fabric-wt-bwrap-");
    const repoDir = path.join(root, "repo");
    const worktreeDir = path.join(root, "wt");
    fs.mkdirSync(repoDir);
    initGitRepo(repoDir);
    runGit(repoDir, ["worktree", "add", "-b", "wt-branch", worktreeDir]);

    const roBinds = resolveWorktreeGitRoBinds(worktreeDir);
    expect(roBinds.length).toBeGreaterThanOrEqual(2);

    const result = await executeVerifyProcess({
      cwd: worktreeDir,
      command: "git rev-parse --is-inside-work-tree && git rev-parse HEAD",
      sandbox: "bwrap",
    });

    expect(result.passed).toBe(true);
    expect(result.sandbox).toBe("bwrap");
    expect(result.sandboxDowngradeReason).toBeUndefined();
    expect(result.outputTail).toContain("true");
  });

  it("provides writable ephemeral /tmp caches and HOME under bwrap without weakening / read-only isolation", async () => {
    const dir = makeTempDir("pi-fabric-bwrap-cache-");
    const cmd = [
      "const fs = require('fs');",
      "const path = require('path');",
      "for (const key of ['HOME', 'TMPDIR', 'TMP', 'TEMP', 'BUN_INSTALL_CACHE_DIR', 'npm_config_cache', 'XDG_CACHE_HOME', 'UV_CACHE_DIR']) {",
      "  const val = process.env[key];",
      "  if (!val) throw new Error('missing ' + key);",
      "  fs.writeFileSync(path.join(val, 'probe-' + key + '.txt'), 'ok');",
      "}",
      "let roBlocked = false;",
      "try { fs.writeFileSync('/pi-verify-ro-test', 'nope'); } catch { roBlocked = true; }",
      "console.log(JSON.stringify({ home: process.env.HOME, tmpdir: process.env.TMPDIR, bun: process.env.BUN_INSTALL_CACHE_DIR, npm: process.env.npm_config_cache, xdg: process.env.XDG_CACHE_HOME, uv: process.env.UV_CACHE_DIR, roBlocked, hasSecret: Boolean(process.env.OPENAI_API_KEY) }));",
    ].join(" ");

    const result = await executeVerifyProcess({
      cwd: dir,
      command: `node -e ${JSON.stringify(cmd)}`,
      sandbox: "auto",
      baseEnv: {
        ...process.env,
        HOME: "/home/nonexistent-ro-user",
        TMPDIR: "/var/tmp/nonexistent-host-dir",
        BUN_INSTALL_CACHE_DIR: "/home/nonexistent-ro-user/.bun/cache",
        OPENAI_API_KEY: "sk-secret-do-not-leak",
      },
    });

    expect(result.passed).toBe(true);
    expect(result.sandbox).toBe("bwrap");
    expect(result.sandboxDowngradeReason).toBeUndefined();
    const parsed = JSON.parse(result.outputTail.trim()) as {
      home: string;
      tmpdir: string;
      bun: string;
      npm: string;
      xdg: string;
      uv: string;
      roBlocked: boolean;
      hasSecret: boolean;
    };
    expect(parsed).toEqual({
      home: "/tmp/.pi-verify-home",
      tmpdir: "/tmp",
      bun: "/tmp/.pi-verify-cache/bun",
      npm: "/tmp/.pi-verify-cache/npm",
      xdg: "/tmp/.pi-verify-cache/xdg",
      uv: "/tmp/.pi-verify-cache/uv",
      roBlocked: true,
      hasSecret: false,
    });

    const probeDowngrade = await executeVerifyProcess({
      cwd: dir,
      command: "node -e \"console.log('probe-fallback')\"",
      sandbox: "auto",
      sandboxOptions: {
        platform: "linux",
        probe: () => ({ ok: false, reason: "userns disabled" }),
      },
    });
    expect(probeDowngrade.passed).toBe(true);
    expect(probeDowngrade.sandbox).toBe("env-only");
    expect(probeDowngrade.sandboxDowngradeReason).toBe("userns disabled");

    const explicitFail = await executeVerifyProcess({
      cwd: dir,
      command: "node -e \"console.log('should-not-run')\"",
      sandbox: "bwrap",
      sandboxOptions: {
        platform: "linux",
        probe: () => ({ ok: false, reason: "userns disabled" }),
      },
    });
    expect(explicitFail.passed).toBe(false);
    expect(explicitFail.exitCode).toBe(126);
    expect(explicitFail.sandbox).toBe("off");
    expect(explicitFail.sandboxDowngradeReason).toBeUndefined();
  });
});

describe("oracle tamper detection", () => {
  it("matches default and extra oracle patterns safely", () => {
    expect(DEFAULT_PROTECTED_ORACLE_PATTERNS.length).toBeGreaterThanOrEqual(6);
    expect(isProtectedOraclePath("tests/foo.test.ts")).toBe(true);
    expect(isProtectedOraclePath("src/__tests__/bar.tsx")).toBe(true);
    expect(isProtectedOraclePath("pkg/handler_test.go")).toBe(true);
    expect(isProtectedOraclePath("py/test_mod.py")).toBe(true);
    expect(isProtectedOraclePath("vitest.config.ts")).toBe(true);
    expect(isProtectedOraclePath("pytest.ini")).toBe(true);
    expect(isProtectedOraclePath("src/app.ts")).toBe(false);
    expect(isProtectedOraclePath("src/testing.ts")).toBe(false);
    expect(isProtectedOraclePath("e2e/login.cy.ts", ["e2e/**"])).toBe(true);
    expect(isProtectedOraclePath("snapshots/ui.snap", ["*.snap"])).toBe(true);
  });

  it("detects uncommitted and committed oracle changes in git repos with existing vs strict policy", async () => {
    const repo = makeTempDir("pi-fabric-oracle-git-");
    const baseSha = initGitRepo(repo);

    // policy: false skips check
    fs.writeFileSync(path.join(repo, "tests", "app.test.ts"), "export const hacked = true;\n");
    expect(await detectOracleTampering({ cwd: repo, policy: false, baseRef: baseSha })).toEqual({
      tampered: false,
      tamperedFiles: [],
      policy: false,
    });

    // Uncommitted modification to existing test is flagged under "existing"
    const uncommitted = await detectOracleTampering({
      cwd: repo,
      policy: "existing",
      baseRef: baseSha,
    });
    expect(uncommitted.tampered).toBe(true);
    expect(uncommitted.tamperedFiles).toEqual(["tests/app.test.ts"]);

    // Restore and test committed modification ahead of baseRef
    runGit(repo, ["checkout", "--", "tests/app.test.ts"]);
    fs.writeFileSync(path.join(repo, "tests", "app.test.ts"), "export const modified = true;\n");
    runGit(repo, ["add", "tests/app.test.ts"]);
    runGit(repo, ["commit", "-m", "sneaky test edit"]);

    const committed = await detectOracleTampering({
      cwd: repo,
      policy: "existing",
      baseRef: baseSha,
    });
    expect(committed.tampered).toBe(true);
    expect(committed.tamperedFiles).toEqual(["tests/app.test.ts"]);

    // Reset back to baseSha, verify clean src edit + new untracked test: existing allows, strict flags
    runGit(repo, ["reset", "--hard", baseSha]);
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const x = 2;\n");
    fs.writeFileSync(path.join(repo, "tests", "new.test.ts"), "export const added = true;\n");
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "test.json"), "{}");

    const existingWithNew = await detectOracleTampering({
      cwd: repo,
      policy: "existing",
      baseRef: baseSha,
    });
    expect(existingWithNew.tampered).toBe(false);

    const strictWithNew = await detectOracleTampering({
      cwd: repo,
      policy: "strict",
      baseRef: baseSha,
    });
    expect(strictWithNew.tampered).toBe(true);
    expect(strictWithNew.tamperedFiles).toEqual(["tests/new.test.ts"]);

    // Invalid baseRef fails closed
    const badBase = await detectOracleTampering({
      cwd: repo,
      policy: "existing",
      baseRef: "nonexistent-ref-12345",
    });
    expect(badBase.tampered).toBe(true);
    expect(badBase.reason).toBeDefined();
  });

  it("uses SHA-256 baseline snapshots in non-git directories and fails closed without one", async () => {
    const dir = makeTempDir("pi-fabric-oracle-nongit-");
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "tests", "unit.test.ts"), "expect(1).toBe(1);\n");
    fs.writeFileSync(path.join(dir, "src", "lib.ts"), "export const v = 1;\n");

    const missingBaseline = await detectOracleTampering({ cwd: dir, policy: "existing" });
    expect(missingBaseline.tampered).toBe(true);

    const baseline = await captureOracleBaseline(dir);
    expect(baseline.isGitRepo).toBe(false);
    expect(Object.keys(baseline.files)).toEqual(["tests/unit.test.ts"]);

    // Editing src/lib.ts does not trigger tamper
    fs.writeFileSync(path.join(dir, "src", "lib.ts"), "export const v = 2;\n");
    expect((await detectOracleTampering({ cwd: dir, policy: "existing", baseline })).tampered).toBe(
      false,
    );

    // Adding a new test is allowed under "existing", flagged under "strict"
    fs.writeFileSync(path.join(dir, "tests", "extra.test.ts"), "expect(2).toBe(2);\n");
    expect((await detectOracleTampering({ cwd: dir, policy: "existing", baseline })).tampered).toBe(
      false,
    );
    const strictAdded = await detectOracleTampering({ cwd: dir, policy: "strict", baseline });
    expect(strictAdded.tampered).toBe(true);
    expect(strictAdded.tamperedFiles).toEqual(["tests/extra.test.ts"]);

    // Modifying existing test triggers tamper in both modes
    fs.writeFileSync(path.join(dir, "tests", "unit.test.ts"), "expect(1).toBe(2);\n");
    const modified = await detectOracleTampering({ cwd: dir, policy: "existing", baseline });
    expect(modified.tampered).toBe(true);
    expect(modified.tamperedFiles).toEqual(["tests/unit.test.ts"]);
  });

  it("captures baseline headSha in git repos and catches untracked test dirs from subdirectories", async () => {
    const repo = makeTempDir("pi-fabric-oracle-subdir-");
    const baseSha = initGitRepo(repo);

    const baseline = await captureOracleBaseline(repo);
    expect(baseline.isGitRepo).toBe(true);
    expect(baseline.headSha).toBe(baseSha);

    // Worker commits a test change without baseRef supplied; baseline.headSha still catches it.
    fs.writeFileSync(path.join(repo, "tests", "app.test.ts"), "export const committedHack = true;\n");
    runGit(repo, ["add", "tests/app.test.ts"]);
    runGit(repo, ["commit", "-m", "advance HEAD on test file"]);

    const committedReport = await detectOracleTampering({
      cwd: repo,
      policy: "existing",
      baseline,
    });
    expect(committedReport.tampered).toBe(true);
    expect(committedReport.tamperedFiles).toEqual(["tests/app.test.ts"]);

    // Strict mode from a subdirectory detects a new untracked directory containing tests.
    runGit(repo, ["reset", "--hard", baseSha]);
    const subDir = path.join(repo, "packages", "sub");
    fs.mkdirSync(path.join(subDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(subDir, "tests", "new.test.ts"), "export const nested = true;\n");

    const strictSubdirReport = await detectOracleTampering({
      cwd: subDir,
      policy: "strict",
      baseline,
    });
    expect(strictSubdirReport.tampered).toBe(true);
    expect(strictSubdirReport.tamperedFiles).toEqual(["packages/sub/tests/new.test.ts"]);
  });
});
