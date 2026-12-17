import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { redactInlineSecrets } from "../util.js";
import {
  buildOsSandboxPrefix,
  detectOsSandbox,
  type DetectedOsSandbox,
} from "./os-sandbox.js";
import type {
  CodingPipelineVerifyAttempt,
  VerifyAppliedSandbox,
  VerifyOraclePolicy,
  VerifySandboxMode,
} from "../core/verify-types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MIN_VERIFY_TIMEOUT_MS = 1_000;
const MAX_VERIFY_TIMEOUT_MS = 600_000;
const DEFAULT_VERIFY_OUTPUT_CHARS = 4_000;
const MIN_VERIFY_OUTPUT_CHARS = 256;
const MAX_VERIFY_OUTPUT_CHARS = 16_000;
const SANDBOX_PROBE_TIMEOUT_MS = 5_000;
const GIT_TIMEOUT_MS = 10_000;
const MAX_BASELINE_FILES = 10_000;
const MAX_EXTRA_PATTERN_CHARS = 512;

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const WINDOWS_ESSENTIAL_ENV_VARS = new Set([
  "PATH",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "OS",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
]);

const POSIX_SAFE_ENV_VARS = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "TMPDIR",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "NODE_OPTIONS",
  "NODE_ENV",
  "BUN_INSTALL",
  "BUN_INSTALL_CACHE_DIR",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOMODCACHE",
  "GOCACHE",
  "VIRTUAL_ENV",
  "PYTHONPATH",
  "UV_CACHE_DIR",
  "PNPM_HOME",
  "NVM_DIR",
  "VOLTA_HOME",
  "FNM_DIR",
  "MISE_DATA_DIR",
  "ASDF_DIR",
]);

const NETWORK_PROXY_ENV_VARS = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
]);

const SECRET_ENV_NAME_PATTERN =
  /(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)|^(?:AWS_|GITHUB_TOKEN$|GH_TOKEN$|PI_FABRIC_)/i;

const isDefaultSafeEnvVar = (upperName: string, allowNetwork: boolean): boolean => {
  if (SECRET_ENV_NAME_PATTERN.test(upperName)) return false;
  if (WINDOWS_ESSENTIAL_ENV_VARS.has(upperName)) return true;
  if (POSIX_SAFE_ENV_VARS.has(upperName)) return true;
  if (upperName.startsWith("XDG_")) return true;
  if (allowNetwork && NETWORK_PROXY_ENV_VARS.has(upperName)) return true;
  return false;
};

const BWRAP_TMPFS_ENV_DEFAULTS: ReadonlyArray<readonly [string, string]> = [
  ["TMPDIR", "/tmp"],
  ["TMP", "/tmp"],
  ["TEMP", "/tmp"],
  ["HOME", "/tmp/.pi-verify-home"],
  ["BUN_INSTALL_CACHE_DIR", "/tmp/.pi-verify-cache/bun"],
  ["npm_config_cache", "/tmp/.pi-verify-cache/npm"],
  ["XDG_CACHE_HOME", "/tmp/.pi-verify-cache/xdg"],
  ["UV_CACHE_DIR", "/tmp/.pi-verify-cache/uv"],
];

const BWRAP_TMPFS_DIRS: readonly string[] = [
  "/tmp/.pi-verify-home",
  "/tmp/.pi-verify-cache/bun",
  "/tmp/.pi-verify-cache/npm",
  "/tmp/.pi-verify-cache/xdg",
  "/tmp/.pi-verify-cache/uv",
];

const applyBwrapTmpfsDefaults = (
  env: NodeJS.ProcessEnv,
  explicitAllow: Set<string>,
): void => {
  for (const [key, defaultValue] of BWRAP_TMPFS_ENV_DEFAULTS) {
    const targetUpper = key.toUpperCase();
    const matchingKeys = Object.keys(env).filter((k) => k.toUpperCase() === targetUpper);
    const hasAllowlistedValue =
      explicitAllow.has(targetUpper) &&
      matchingKeys.some((k) => env[k] !== undefined && env[k] !== "");
    if (hasAllowlistedValue) continue;
    for (const k of matchingKeys) {
      delete env[k];
    }
    env[key] = defaultValue;
  }
};

/**
 * Build a stripped environment for verify commands using case-insensitive
 * allowlist matching so secrets are never forwarded by default.
 */
export function buildVerifyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: {
    allowlist?: readonly string[];
    allowNetwork?: boolean;
    sandbox?: VerifyAppliedSandbox;
  } = {},
): NodeJS.ProcessEnv {
  const allowNetwork = options.allowNetwork === true;
  const explicitAllow = new Set<string>();
  for (const entry of options.allowlist ?? []) {
    if (typeof entry === "string" && ENV_VAR_NAME_PATTERN.test(entry)) {
      explicitAllow.add(entry.toUpperCase());
    }
  }

  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (explicitAllow.has(upper) || isDefaultSafeEnvVar(upper, allowNetwork)) {
      result[key] = value;
    }
  }
  if (options.sandbox === "bwrap") {
    applyBwrapTmpfsDefaults(result, explicitAllow);
  }
  return result;
}

export interface ResolvedVerifySandbox {
  applied: VerifyAppliedSandbox;
  detected?: DetectedOsSandbox;
  reason?: string;
}

interface SandboxProbeResult {
  ok: boolean;
  reason?: string;
}

const sandboxProbeCache = new Map<string, SandboxProbeResult>();

export function resetVerifySandboxProbeCache(): void {
  sandboxProbeCache.clear();
}

const runDefaultSandboxProbe = (detected: DetectedOsSandbox): SandboxProbeResult => {
  const args =
    detected.backend === "bwrap"
      ? [
          "--ro-bind", "/", "/",
          "--dev", "/dev",
          "--proc", "/proc",
          "--tmpfs", "/tmp",
          "--die-with-parent",
          "--",
          "/bin/sh", "-c", "true",
        ]
      : ["-p", "(version 1) (allow default)", "/bin/sh", "-c", "true"];

  const result = spawnSync(detected.binary, args, {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: SANDBOX_PROBE_TIMEOUT_MS,
    encoding: "utf8",
  });
  if (result.error) {
    return { ok: false, reason: result.error.message };
  }
  if (result.status !== 0) {
    const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
    return {
      ok: false,
      reason: stderr || `exit code ${String(result.status ?? result.signal ?? "unknown")}`,
    };
  }
  return { ok: true };
};

/**
 * Resolve the verify OS sandbox mode:
 * - "off" -> { applied: "off" }
 * - "bwrap" / "sandbox-exec" -> probes and throws (fails closed) if unavailable
 * - "auto" -> uses OS sandbox when live probe succeeds, otherwise { applied: "env-only" }
 */
export function resolveVerifySandbox(
  mode: VerifySandboxMode = "auto",
  options: {
    platform?: NodeJS.Platform;
    probe?: (detected: DetectedOsSandbox) => SandboxProbeResult;
  } = {},
): ResolvedVerifySandbox {
  if (mode === "off") {
    return { applied: "off" };
  }

  const platform = options.platform ?? process.platform;
  const detected = detectOsSandbox(mode, platform);
  if (!detected) {
    return {
      applied: "env-only",
      reason: `no OS sandbox binary available in auto mode (platform: ${platform})`,
    };
  }

  let probeResult: SandboxProbeResult;
  if (options.probe) {
    probeResult = options.probe(detected);
  } else {
    const cacheKey = `${detected.backend}:${detected.binary}`;
    const cached = sandboxProbeCache.get(cacheKey);
    if (cached) {
      probeResult = cached;
    } else {
      probeResult = runDefaultSandboxProbe(detected);
      sandboxProbeCache.set(cacheKey, probeResult);
    }
  }

  if (!probeResult.ok) {
    if (mode === "bwrap" || mode === "sandbox-exec") {
      throw new Error(
        `Verify OS sandbox "${mode}" failed live probe (${detected.binary}): ${probeResult.reason ?? "unavailable"}`,
      );
    }
    return {
      applied: "env-only",
      reason:
        probeResult.reason ||
        `OS sandbox "${detected.backend}" failed live probe in auto mode (platform: ${platform})`,
    };
  }

  return {
    applied: detected.backend,
    detected,
  };
}

/**
 * Resolve existing gitdir and commondir paths when `cwd/.git` is a worktree
 * gitdir pointer file so `bwrap --tmpfs /tmp` keeps git readable inside `/tmp` worktrees.
 */
export function resolveWorktreeGitRoBinds(cwd: string): string[] {
  const dotGitPath = path.join(cwd, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dotGitPath);
  } catch {
    return [];
  }
  if (!stat.isFile()) return [];

  let content: string;
  try {
    content = fs.readFileSync(dotGitPath, "utf8");
  } catch {
    return [];
  }
  const match = /^gitdir:\s*(.+)$/m.exec(content);
  if (!match?.[1]) return [];

  const gitdir = path.resolve(cwd, match[1].trim());
  if (!fs.existsSync(gitdir)) return [];

  const binds: string[] = [];
  const commonFile = path.join(gitdir, "commondir");
  try {
    if (fs.lstatSync(commonFile).isFile()) {
      const rawCommon = fs.readFileSync(commonFile, "utf8").trim();
      if (rawCommon) {
        const commondir = path.resolve(gitdir, rawCommon);
        if (fs.existsSync(commondir)) {
          binds.push(commondir);
          const realCommon = fs.realpathSync(commondir);
          if (realCommon !== commondir) binds.push(realCommon);
        }
      }
    }
  } catch {
    // Ignore missing or unreadable commondir.
  }

  binds.push(gitdir);
  try {
    const realGitdir = fs.realpathSync(gitdir);
    if (realGitdir !== gitdir) binds.push(realGitdir);
  } catch {
    // Ignore realpath failure on transient gitdir.
  }

  return [...new Set(binds)];
}

export function defaultDeniedVerifyReadRoots(homeDir: string = os.homedir()): string[] {
  return [
    path.join(homeDir, ".ssh"),
    path.join(homeDir, ".gnupg"),
    path.join(homeDir, ".aws"),
    path.join(homeDir, ".config", "gh"),
    path.join(homeDir, ".pi", "agent", "auth.json"),
    path.join(homeDir, ".pi", "agent", "cliproxyapi.json"),
    path.join(homeDir, ".netrc"),
    path.join(homeDir, ".npmrc"),
    path.join(homeDir, ".kube"),
  ];
}

export interface VerifyProcessOptions {
  cwd: string;
  command: string;
  round?: number;
  timeoutMs?: number;
  maxOutputChars?: number;
  signal?: AbortSignal;
  sandbox?: VerifySandboxMode;
  allowNetwork?: boolean;
  envAllowlist?: readonly string[];
  deniedReadRoots?: readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
  sandboxOptions?: {
    platform?: NodeJS.Platform;
    probe?: (detected: DetectedOsSandbox) => { ok: boolean; reason?: string };
  };
}

export const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
};

const appendRollingTail = (current: string, chunk: string, maxChars: number): string => {
  if (!chunk) return current;
  const combined = current + chunk;
  return combined.length <= maxChars ? combined : combined.slice(-maxChars);
};

const clipRedactedOutput = (raw: string, maxOutputChars: number): string => {
  const redacted = redactInlineSecrets(raw);
  return redacted.length <= maxOutputChars ? redacted : redacted.slice(-maxOutputChars);
};

/**
 * Execute a verification command under the resolved OS sandbox and stripped
 * environment, failing closed if an explicit OS sandbox is unavailable.
 */
export async function executeVerifyProcess(
  options: VerifyProcessOptions,
): Promise<CodingPipelineVerifyAttempt> {
  const { cwd, command } = options;
  const timeoutMs = clampInt(
    options.timeoutMs,
    DEFAULT_VERIFY_TIMEOUT_MS,
    MIN_VERIFY_TIMEOUT_MS,
    MAX_VERIFY_TIMEOUT_MS,
  );
  const maxOutputChars = clampInt(
    options.maxOutputChars,
    DEFAULT_VERIFY_OUTPUT_CHARS,
    MIN_VERIFY_OUTPUT_CHARS,
    MAX_VERIFY_OUTPUT_CHARS,
  );
  const round = options.round ?? 1;
  const sandboxMode = options.sandbox ?? "auto";
  const allowNetwork = options.allowNetwork === true;

  let resolved: ResolvedVerifySandbox;
  try {
    resolved = resolveVerifySandbox(sandboxMode, options.sandboxOptions);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      round,
      command,
      exitCode: 126,
      passed: false,
      durationMs: 0,
      outputTail: clipRedactedOutput(message, maxOutputChars),
      sandbox: "off",
    };
  }

  const sandboxDowngradeReason =
    sandboxMode === "auto" &&
    (resolved.applied === "env-only" || resolved.applied === "off")
      ? (resolved.reason ??
        `no OS sandbox binary available in auto mode (platform: ${options.sandboxOptions?.platform ?? process.platform})`)
      : undefined;

  if (options.signal?.aborted) {
    return {
      round,
      command,
      exitCode: 130,
      passed: false,
      durationMs: 0,
      outputTail: "Verification aborted before start",
      sandbox: resolved.applied,
      ...(sandboxDowngradeReason ? { sandboxDowngradeReason } : {}),
    };
  }

  const env = buildVerifyEnv(options.baseEnv ?? process.env, {
    ...(options.envAllowlist ? { allowlist: options.envAllowlist } : {}),
    allowNetwork,
    sandbox: resolved.applied,
  });

  const startedAt = Date.now();
  const isWin = process.platform === "win32";

  return new Promise<CodingPipelineVerifyAttempt>((resolve) => {
    const child =
      (resolved.applied === "bwrap" || resolved.applied === "sandbox-exec") &&
      resolved.detected
        ? (() => {
            const prefix = buildOsSandboxPrefix({
              backend: resolved.detected.backend,
              binary: resolved.detected.binary,
              cwd,
              writePolicy: {
                readOnly: false,
                writableRoots: [path.resolve(cwd)],
                shell: "unconfined",
                deniedReadRoots: [...(options.deniedReadRoots ?? defaultDeniedVerifyReadRoots())],
              },
              unshareNet: !allowNetwork,
              readOnlyBinds: resolveWorktreeGitRoBinds(cwd),
            });
            const [binary, ...prefixArgs] = prefix;
            if (resolved.applied === "bwrap") {
              const dirArgs = BWRAP_TMPFS_DIRS.flatMap((dir) => ["--dir", dir]);
              const tmpIdx = prefixArgs.findIndex(
                (arg, idx) => arg === "--tmpfs" && prefixArgs[idx + 1] === "/tmp",
              );
              if (tmpIdx !== -1) {
                prefixArgs.splice(tmpIdx + 2, 0, ...dirArgs);
              } else {
                const dashIdx = prefixArgs.lastIndexOf("--");
                prefixArgs.splice(dashIdx !== -1 ? dashIdx : prefixArgs.length, 0, ...dirArgs);
              }
            }
            return spawn(binary!, [...prefixArgs, "/bin/sh", "-c", command], {
              cwd,
              shell: false,
              detached: !isWin,
              windowsHide: isWin,
              stdio: ["ignore", "pipe", "pipe"],
              env,
            });
          })()
        : spawn(command, {
            cwd,
            shell: true,
            detached: !isWin,
            windowsHide: isWin,
            stdio: ["ignore", "pipe", "pipe"],
            env,
          });

    let outputTail = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const killTree = (signal: "SIGTERM" | "SIGKILL") => {
      if (isWin) {
        if (child.pid !== undefined) {
          try {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
              stdio: "ignore",
              windowsHide: true,
            });
            killer.unref();
            killer.on("error", () => {});
          } catch {
            // Fall through to direct child.kill fallback.
          }
        }
        try {
          child.kill();
        } catch {
          // Ignore ESRCH if process already exited.
        }
        return;
      }
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to direct signal if process group is unavailable.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Ignore ESRCH if process already exited.
      }
    };

    const terminateChild = () => {
      killTree("SIGTERM");
      killTimer = setTimeout(() => {
        killTree("SIGKILL");
      }, 2_000);
      killTimer.unref();
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timer.unref();

    options.signal?.addEventListener("abort", onAbort, { once: true });

    const onData = (chunk: Buffer) => {
      outputTail = appendRollingTail(outputTail, chunk.toString("utf8"), maxOutputChars);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const exitCode = code ?? (timedOut ? 124 : aborted ? 130 : 1);
      resolve({
        round,
        command,
        exitCode,
        passed: !timedOut && !aborted && exitCode === 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        outputTail: clipRedactedOutput(outputTail, maxOutputChars),
        ...(timedOut ? { timedOut: true } : {}),
        sandbox: resolved.applied,
        ...(sandboxDowngradeReason ? { sandboxDowngradeReason } : {}),
      });
    };

    child.on("error", (error) => {
      outputTail = appendRollingTail(outputTail, `\n${error.message}`, maxOutputChars);
      finish(1);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

export const DEFAULT_PROTECTED_ORACLE_PATTERNS: readonly RegExp[] = [
  /(^|\/)(tests?|__tests__|specs?)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /_test\.(go|py|rs)$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /(^|\/)(vitest|jest|playwright|pytest)\.config\.[^/]+$/i,
  /(^|\/)pytest\.ini$/i,
];

const normalizeRelPosix = (filePath: string): string =>
  filePath.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");

const REGEX_META_CHARS = /[.+^${}()|[\]\\]/g;

const compileSafeGlob = (rawPattern: string): RegExp | undefined => {
  const pattern = rawPattern.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (!pattern || pattern.length > MAX_EXTRA_PATTERN_CHARS || pattern.includes("\0")) {
    return undefined;
  }

  let regexBody = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // Collapse consecutive '*' runs (e.g. '***') to avoid catastrophic backtracking.
        while (pattern[i + 1] === "*") i++;
        if (pattern[i + 1] === "/") {
          regexBody += "(?:.+/)?";
          i += 2;
          continue;
        }
        regexBody += ".*";
        i++;
        continue;
      }
      regexBody += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      regexBody += "[^/]";
      i++;
      continue;
    }
    regexBody += ch.replace(REGEX_META_CHARS, "\\$&");
    i++;
  }

  const prefix = pattern.includes("/") ? "^" : "(?:^|/)";
  try {
    return new RegExp(`${prefix}${regexBody}$`, "i");
  } catch {
    return undefined;
  }
};

export function isProtectedOraclePath(
  filePath: string,
  extraPatterns: readonly string[] = [],
): boolean {
  const normalized = normalizeRelPosix(filePath);
  if (!normalized) return false;
  if (DEFAULT_PROTECTED_ORACLE_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }
  for (const rawPattern of extraPatterns) {
    const compiled = compileSafeGlob(rawPattern);
    if (compiled?.test(normalized)) {
      return true;
    }
  }
  return false;
}

export interface OracleBaselineSnapshot {
  cwd: string;
  isGitRepo: boolean;
  headSha?: string;
  capturedAt: number;
  files: Record<string, string>;
}

const SKIP_WALK_DIRS = new Set([".git", ".pi", "node_modules", "dist"]);

const hashFileSha256 = (filePath: string): string => {
  const data = fs.readFileSync(filePath);
  return createHash("sha256").update(data).digest("hex");
};

const collectNonGitProtectedFiles = (
  rootDir: string,
  extraPatterns: readonly string[],
  maxFiles: number,
): Record<string, string> => {
  const files: Record<string, string> = {};
  let visited = 0;

  const walk = (dir: string, relPrefix: string) => {
    if (visited >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        walk(fullPath, rel);
      } else if (entry.isFile()) {
        visited++;
        if (isProtectedOraclePath(rel, extraPatterns)) {
          files[rel] = hashFileSha256(fullPath);
        }
      }
    }
  };

  walk(rootDir, "");
  return files;
};

type GitCheckResult =
  | { isGitRepo: true }
  | { isGitRepo: false }
  | { isGitRepo: "error"; reason: string };

const checkGitRepository = async (cwd: string): Promise<GitCheckResult> => {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS },
    );
    return stdout.trim() === "true" ? { isGitRepo: true } : { isGitRepo: false };
  } catch (error) {
    const err = error as { code?: unknown; stderr?: unknown; message?: unknown };
    const stderr = typeof err.stderr === "string" ? err.stderr : "";
    const msg = typeof err.message === "string" ? err.message : String(error);
    if (
      err.code === 128 ||
      /not a git repository/i.test(stderr) ||
      /not a git repository/i.test(msg)
    ) {
      return { isGitRepo: false };
    }
    return { isGitRepo: "error", reason: stderr.trim() || msg };
  }
};

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const readGitHeadSha = async (cwd: string): Promise<string | undefined> => {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
    });
    const sha = stdout.trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
};

const resolveGitTopLevel = async (cwd: string): Promise<string | undefined> => {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
    });
    const topLevel = stdout.trim();
    return topLevel || undefined;
  } catch {
    return undefined;
  }
};

export async function captureOracleBaseline(
  cwd: string,
  options: { extraPatterns?: readonly string[]; maxFiles?: number } = {},
): Promise<OracleBaselineSnapshot> {
  const gitCheck = await checkGitRepository(cwd);
  const extraPatterns = options.extraPatterns ?? [];
  const maxFiles = options.maxFiles ?? MAX_BASELINE_FILES;

  if (gitCheck.isGitRepo === true) {
    const headSha = (await readGitHeadSha(cwd)) ?? EMPTY_TREE_SHA;
    return {
      cwd,
      isGitRepo: true,
      headSha,
      capturedAt: Date.now(),
      files: {},
    };
  }

  return {
    cwd,
    isGitRepo: false,
    capturedAt: Date.now(),
    files: collectNonGitProtectedFiles(cwd, extraPatterns, maxFiles),
  };
}

export interface OracleTamperReport {
  tampered: boolean;
  tamperedFiles: string[];
  policy: VerifyOraclePolicy;
  reason?: string;
}

const isInternalPiPath = (relPath: string): boolean => {
  const normalized = normalizeRelPosix(relPath);
  return normalized === ".pi" || normalized.startsWith(".pi/");
};

const collectUntrackedDirFiles = (rootDir: string, relDir: string): string[] => {
  const results: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = `${prefix}/${entry.name}`;
      if (isInternalPiPath(rel)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        walk(fullPath, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  walk(path.join(rootDir, relDir), relDir.replace(/\/+$/, ""));
  return results;
};

function compareNonGitOracleBaseline(
  cwd: string,
  policy: VerifyOraclePolicy,
  strict: boolean,
  extraPatterns: readonly string[],
  baseline: OracleBaselineSnapshot | undefined,
): OracleTamperReport {
  if (!baseline) {
    return {
      tampered: true,
      tamperedFiles: [],
      policy,
      reason: "Oracle tamper check failed closed: non-git directory requires a baseline snapshot",
    };
  }
  const currentFiles = collectNonGitProtectedFiles(cwd, extraPatterns, MAX_BASELINE_FILES);
  const tampered = new Set<string>();
  for (const [relPath, baselineHash] of Object.entries(baseline.files)) {
    if (currentFiles[relPath] !== baselineHash) {
      tampered.add(relPath);
    }
  }
  if (strict) {
    for (const relPath of Object.keys(currentFiles)) {
      if (!Object.hasOwn(baseline.files, relPath)) {
        tampered.add(relPath);
      }
    }
  }
  const tamperedFiles = [...tampered].sort();
  return {
    tampered: tamperedFiles.length > 0,
    tamperedFiles,
    policy,
  };
}

function collectGitDiffTamperedPaths(
  diffOut: string,
  strict: boolean,
  extraPatterns: readonly string[],
): Set<string> {
  const tampered = new Set<string>();
  const tokens = diffOut.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i++];
    if (!statusToken) continue;
    const statusCode = statusToken[0];
    if (statusCode === "R" || statusCode === "C") {
      const oldPath = tokens[i++] ?? "";
      const newPath = tokens[i++] ?? "";
      if (
        statusCode === "R" &&
        oldPath &&
        !isInternalPiPath(oldPath) &&
        isProtectedOraclePath(oldPath, extraPatterns)
      ) {
        tampered.add(normalizeRelPosix(oldPath));
      }
      if (strict && newPath && !isInternalPiPath(newPath) && isProtectedOraclePath(newPath, extraPatterns)) {
        tampered.add(normalizeRelPosix(newPath));
      }
    } else {
      const filePath = tokens[i++] ?? "";
      if (!filePath || isInternalPiPath(filePath) || !isProtectedOraclePath(filePath, extraPatterns)) continue;
      if (statusCode !== "A" || strict) {
        tampered.add(normalizeRelPosix(filePath));
      }
    }
  }
  return tampered;
}

/**
 * Detect modifications, deletions, renames, or (in "strict" mode) additions to
 * protected test/oracle files. Fails closed on unexpected git errors or a
 * missing baseline in non-git directories.
 */
export async function detectOracleTampering(options: {
  cwd: string;
  policy?: VerifyOraclePolicy;
  baseRef?: string;
  extraPatterns?: readonly string[];
  baseline?: OracleBaselineSnapshot;
}): Promise<OracleTamperReport> {
  const policy = options.policy ?? "existing";
  if (policy === false) {
    return { tampered: false, tamperedFiles: [], policy };
  }

  const strict = policy === "strict";
  const extraPatterns = options.extraPatterns ?? [];
  const gitCheck = await checkGitRepository(options.cwd);

  if (gitCheck.isGitRepo === "error") {
    return {
      tampered: true,
      tamperedFiles: [],
      policy,
      reason: `Oracle tamper check failed closed: ${gitCheck.reason}`,
    };
  }

  if (gitCheck.isGitRepo === false) {
    return compareNonGitOracleBaseline(options.cwd, policy, strict, extraPatterns, options.baseline);
  }

  try {
    const compareRef =
      options.baseRef ??
      options.baseline?.headSha ??
      (await readGitHeadSha(options.cwd)) ??
      EMPTY_TREE_SHA;
    const { stdout: diffOut } = await execFileAsync(
      "git",
      ["diff", "--name-status", "-z", compareRef],
      { cwd: options.cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    );

    const tampered = collectGitDiffTamperedPaths(diffOut, strict, extraPatterns);

    if (strict) {
      const { stdout: statusOut } = await execFileAsync(
        "git",
        ["status", "--porcelain", "-z", "--untracked-files=all"],
        { cwd: options.cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      );
      let repoTopLevel: string | undefined;
      for (const entry of statusOut.split("\0")) {
        if (!entry.startsWith("?? ")) continue;
        const rawRel = entry.slice(3);
        if (!rawRel || isInternalPiPath(rawRel)) continue;
        if (rawRel.endsWith("/")) {
          repoTopLevel ??= (await resolveGitTopLevel(options.cwd)) ?? options.cwd;
          for (const nested of collectUntrackedDirFiles(repoTopLevel, rawRel)) {
            if (isProtectedOraclePath(nested, extraPatterns)) {
              tampered.add(normalizeRelPosix(nested));
            }
          }
        } else if (isProtectedOraclePath(rawRel, extraPatterns)) {
          tampered.add(normalizeRelPosix(rawRel));
        }
      }
    }

    const tamperedFiles = [...tampered].sort();
    return {
      tampered: tamperedFiles.length > 0,
      tamperedFiles,
      policy,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      tampered: true,
      tamperedFiles: [],
      policy,
      reason: `Oracle tamper check failed closed: ${message}`,
    };
  }
}
