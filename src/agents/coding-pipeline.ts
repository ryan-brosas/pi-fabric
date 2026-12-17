import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  stepDaemonVerifyGate,
  type VerifiedVerifyGateState,
} from "../verified/daemon.js";
import { resolveAgentDir } from "../core/agent-dir.js";
import {
  captureOracleBaseline,
  detectOracleTampering,
  executeVerifyProcess,
  type OracleBaselineSnapshot,
  type OracleTamperReport,
} from "./verify-security.js";

export {
  captureOracleBaseline,
  detectOracleTampering,
  stepDaemonVerifyGate,
  type OracleBaselineSnapshot,
  type OracleTamperReport,
};
import type { AgentWorktreeMergeStrategy } from "./worktree-manager.js";
import type {
  CodingPipelineAutoMergeConfig,
  CodingPipelineAutoMergeInput,
  CodingPipelineSettlement,
  CodingPipelineVerifyAttempt,
  CodingPipelineVerifyInput,
  CodingPipelineVerifyResult,
  VerifyOraclePolicy,
  VerifySandboxMode,
} from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_FIX_ROUNDS = 2;
const MAX_ALLOWED_FIX_ROUNDS = 5;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MIN_VERIFY_TIMEOUT_MS = 1_000;
const MAX_VERIFY_TIMEOUT_MS = 600_000;
const DEFAULT_VERIFY_OUTPUT_CHARS = 4_000;
const MIN_VERIFY_OUTPUT_CHARS = 256;
const MAX_VERIFY_OUTPUT_CHARS = 16_000;
const MAX_REPAIR_PROMPT_CHARS = 3_000;

export interface ResolvedVerifyConfig {
  command: string;
  maxFixRounds: number;
  timeoutMs: number;
  maxOutputChars: number;
  sandbox: VerifySandboxMode;
  allowNetwork: boolean;
  envAllowlist?: string[];
  protectTests: VerifyOraclePolicy;
  protectedTestPatterns?: string[];
}

export interface CodingPipelineDefaults {
  defaultVerifyCommand?: string;
  maxFixRounds?: number;
  verifyTimeoutMs?: number;
  strategy?: AgentWorktreeMergeStrategy;
  parkOnDirtyParent?: boolean;
  verifySandbox?: VerifySandboxMode;
  verifyAllowNetwork?: boolean;
  verifyEnvAllowlist?: string[];
  protectTests?: VerifyOraclePolicy;
  protectedTestPatterns?: string[];
  verifyAfterMerge?: boolean;
}

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
};

const verifySandboxRank = (mode: VerifySandboxMode | undefined): number => {
  if (mode === "bwrap" || mode === "sandbox-exec") return 2;
  if (mode === "auto") return 1;
  if (mode === "off") return 0;
  return -1;
};

const verifyOraclePolicyRank = (policy: VerifyOraclePolicy | undefined): number => {
  if (policy === "strict") return 3;
  if (policy === "existing" || policy === true) return 2;
  if (policy === false) return 1;
  return 0;
};

const unionUniqueStrings = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): string[] | undefined => {
  const merged = [...new Set([...(a ?? []), ...(b ?? [])].map((s) => s.trim()).filter(Boolean))];
  return merged.length > 0 ? merged : undefined;
};

const narrowAllowlist = (
  base: readonly string[] | undefined,
  requested: readonly string[] | undefined,
): string[] | undefined => {
  const baseNormalized = unionUniqueStrings(base, undefined);
  if (!baseNormalized) return undefined;
  if (!requested) return baseNormalized;
  const requestedSet = new Set(requested.map((s) => s.trim().toUpperCase()).filter(Boolean));
  const narrowed = baseNormalized.filter((entry) => requestedSet.has(entry.toUpperCase()));
  return narrowed.length > 0 ? narrowed : undefined;
};

const resolveVerifySecurityFields = (
  input: {
    sandbox?: VerifySandboxMode;
    allowNetwork?: boolean;
    envAllowlist?: string[];
    protectTests?: VerifyOraclePolicy;
    protectedTestPatterns?: string[];
  },
  defaults: CodingPipelineDefaults,
): Pick<
  ResolvedVerifyConfig,
  "sandbox" | "allowNetwork" | "envAllowlist" | "protectTests" | "protectedTestPatterns"
> => {
  const baseSandbox: VerifySandboxMode = defaults.verifySandbox ?? "auto";
  const sandbox: VerifySandboxMode =
    input.sandbox !== undefined && verifySandboxRank(input.sandbox) >= verifySandboxRank(baseSandbox)
      ? input.sandbox
      : baseSandbox;

  const allowNetwork = defaults.verifyAllowNetwork === true && input.allowNetwork !== false;

  const envAllowlist = narrowAllowlist(defaults.verifyEnvAllowlist, input.envAllowlist);

  const baseProtectTests: VerifyOraclePolicy = defaults.protectTests ?? "existing";
  const protectTests: VerifyOraclePolicy =
    input.protectTests !== undefined &&
    verifyOraclePolicyRank(input.protectTests) >= verifyOraclePolicyRank(baseProtectTests)
      ? input.protectTests
      : baseProtectTests;

  const protectedTestPatterns = unionUniqueStrings(
    defaults.protectedTestPatterns,
    input.protectedTestPatterns,
  );

  return {
    sandbox,
    allowNetwork,
    ...(envAllowlist ? { envAllowlist } : {}),
    protectTests,
    ...(protectedTestPatterns ? { protectedTestPatterns } : {}),
  };
};

export async function isGitRepository(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      { cwd, encoding: "utf8", timeout: 5_000 },
    );
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export function inferVerifyCommand(cwd: string): string | undefined {
  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, unknown>;
      };
      const scripts = pkg.scripts ?? {};
      const runner =
        fs.existsSync(path.join(cwd, "bun.lock")) || fs.existsSync(path.join(cwd, "bun.lockb"))
          ? "bun run"
          : "npm run";
      for (const name of ["typecheck", "test:changed", "test"]) {
        if (typeof scripts[name] === "string" && scripts[name].trim()) {
          return `${runner} ${name}`;
        }
      }
    } catch {
      // Ignore invalid package.json and continue checking language manifests.
    }
  }
  if (fs.existsSync(path.join(cwd, "Cargo.toml"))) return "cargo check";
  if (fs.existsSync(path.join(cwd, "go.mod"))) return "go test ./...";
  if (fs.existsSync(path.join(cwd, "pyproject.toml")) || fs.existsSync(path.join(cwd, "pytest.ini"))) {
    return "pytest";
  }
  return undefined;
}

export function normalizeVerifyConfig(
  input: CodingPipelineVerifyInput | undefined,
  cwd: string,
  defaults: CodingPipelineDefaults = {},
): ResolvedVerifyConfig | undefined {
  if (input === undefined || input === false) return undefined;
  const defaultRounds = clampInt(defaults.maxFixRounds, DEFAULT_MAX_FIX_ROUNDS, 0, MAX_ALLOWED_FIX_ROUNDS);
  const defaultTimeout = clampInt(defaults.verifyTimeoutMs, DEFAULT_VERIFY_TIMEOUT_MS, MIN_VERIFY_TIMEOUT_MS, MAX_VERIFY_TIMEOUT_MS);

  if (input === true) {
    const command = defaults.defaultVerifyCommand?.trim() || inferVerifyCommand(cwd);
    if (!command) return undefined;
    return {
      command,
      maxFixRounds: defaultRounds,
      timeoutMs: defaultTimeout,
      maxOutputChars: DEFAULT_VERIFY_OUTPUT_CHARS,
      ...resolveVerifySecurityFields({}, defaults),
    };
  }

  if (typeof input === "string") {
    const command = input.trim();
    if (!command) throw new Error("verify command must be a non-empty string");
    return {
      command,
      maxFixRounds: defaultRounds,
      timeoutMs: defaultTimeout,
      maxOutputChars: DEFAULT_VERIFY_OUTPUT_CHARS,
      ...resolveVerifySecurityFields({}, defaults),
    };
  }

  if (typeof input === "object" && input !== null) {
    const explicit = input.command !== undefined ? input.command.trim() : undefined;
    if (input.command !== undefined && !explicit) {
      throw new Error("verify.command must be a non-empty string");
    }
    const command = explicit || defaults.defaultVerifyCommand?.trim() || inferVerifyCommand(cwd);
    if (!command) return undefined;
    return {
      command,
      maxFixRounds: clampInt(input.maxFixRounds, defaultRounds, 0, MAX_ALLOWED_FIX_ROUNDS),
      timeoutMs: clampInt(input.timeoutMs, defaultTimeout, MIN_VERIFY_TIMEOUT_MS, MAX_VERIFY_TIMEOUT_MS),
      maxOutputChars: clampInt(input.maxOutputChars, DEFAULT_VERIFY_OUTPUT_CHARS, MIN_VERIFY_OUTPUT_CHARS, MAX_VERIFY_OUTPUT_CHARS),
      ...resolveVerifySecurityFields(input, defaults),
    };
  }

  throw new Error("Invalid verify configuration");
}

export function normalizeAutoMergeConfig(
  input: CodingPipelineAutoMergeInput | undefined,
  defaults: CodingPipelineDefaults = {},
): CodingPipelineAutoMergeConfig | undefined {
  if (input === undefined || input === false) return undefined;
  if (input === true) {
    return {
      enabled: true,
      ...(defaults.strategy ? { strategy: defaults.strategy } : {}),
      parkOnDirtyParent: defaults.parkOnDirtyParent ?? true,
      verifyAfterMerge: defaults.verifyAfterMerge ?? true,
    };
  }
  if (typeof input === "object" && input !== null) {
    const verifyAfterMerge =
      defaults.verifyAfterMerge === false ? (input.verifyAfterMerge ?? false) : true;
    return {
      enabled: true,
      ...(input.strategy ?? defaults.strategy ? { strategy: input.strategy ?? defaults.strategy } : {}),
      ...(input.cleanup !== undefined ? { cleanup: input.cleanup } : {}),
      ...(input.deleteBranch !== undefined ? { deleteBranch: input.deleteBranch } : {}),
      parkOnDirtyParent: input.parkOnDirtyParent ?? defaults.parkOnDirtyParent ?? true,
      ...(input.commitMessage !== undefined ? { commitMessage: input.commitMessage } : {}),
      verifyAfterMerge,
    };
  }
  throw new Error("Invalid autoMerge configuration");
}

export async function runVerifyCommand(
  cwd: string,
  command: string,
  options: {
    timeoutMs?: number;
    maxOutputChars?: number;
    signal?: AbortSignal;
    round?: number;
    sandbox?: VerifySandboxMode;
    allowNetwork?: boolean;
    envAllowlist?: readonly string[];
  } = {},
): Promise<CodingPipelineVerifyAttempt> {
  return executeVerifyProcess({
    cwd,
    command,
    ...options,
  });
}

export function formatVerifyRepairPrompt(
  attempt: CodingPipelineVerifyAttempt,
  round: number,
  maxFixRounds: number,
): string {
  const tamperedList = attempt.tamperedFiles?.length
    ? attempt.tamperedFiles.join(", ")
    : "(protected test/oracle files)";
  const oracleBanner = attempt.oracleTampered
    ? `ORACLE INTEGRITY VIOLATION: Protected test/oracle files were modified (${tamperedList}). Restore those protected test files to their original baseline and fix the real source code instead of weakening or altering tests.\n\n`
    : "";
  const header = [
    `${oracleBanner}Verification failed (repair round ${round}/${maxFixRounds}). Fix the root cause cleanly and stop when ready to re-verify.`,
    `Command: ${attempt.command}`,
    `Exit code: ${attempt.exitCode}${attempt.timedOut ? " (timed out)" : ""}`,
  ].join("\n");
  const tailBudget = Math.max(200, MAX_REPAIR_PROMPT_CHARS - header.length - 32);
  const tail =
    attempt.outputTail.length <= tailBudget
      ? attempt.outputTail
      : `...\n${attempt.outputTail.slice(-(tailBudget - 4))}`;
  const full = `${header}\n\nOutput tail:\n${tail || "(no output)"}`;
  return full.length <= MAX_REPAIR_PROMPT_CHARS ? full : full.slice(0, MAX_REPAIR_PROMPT_CHARS);
}

export async function runVerifyFixLoop(params: {
  cwd: string;
  config: ResolvedVerifyConfig;
  baseRef?: string;
  baseline?: OracleBaselineSnapshot;
  requestFix?: (prompt: string, attempt: CodingPipelineVerifyAttempt, round: number) => Promise<boolean>;
  signal?: AbortSignal;
  onAttempt?: (attempt: CodingPipelineVerifyAttempt) => void;
}): Promise<CodingPipelineVerifyResult> {
  const { cwd, config, requestFix, signal, onAttempt } = params;
  const maxFixRounds = config.maxFixRounds;
  const oraclePolicy: VerifyOraclePolicy = config.protectTests ?? "existing";
  let baseline = params.baseline;
  if (baseline === undefined && oraclePolicy !== false) {
    baseline = await captureOracleBaseline(cwd, {
      ...(config.protectedTestPatterns ? { extraPatterns: config.protectedTestPatterns } : {}),
    });
  }

  let state: VerifiedVerifyGateState = { phase: "Idle", fixRounds: 0 };
  const attempts: CodingPipelineVerifyAttempt[] = [];
  const allTamperedFiles = new Set<string>();
  let anyOracleTampered = false;

  let outcome = stepDaemonVerifyGate(maxFixRounds, state, {
    type: "Evaluate",
    hasVerify: true,
    passed: false,
  });
  state = outcome.next;

  while (state.phase === "Verifying") {
    if (signal?.aborted) {
      outcome = stepDaemonVerifyGate(maxFixRounds, state, { type: "Abort" });
      state = outcome.next;
      break;
    }

    const round = attempts.length + 1;
    const attempt = await runVerifyCommand(cwd, config.command, {
      timeoutMs: config.timeoutMs,
      maxOutputChars: config.maxOutputChars,
      sandbox: config.sandbox,
      allowNetwork: config.allowNetwork,
      ...(config.envAllowlist ? { envAllowlist: config.envAllowlist } : {}),
      ...(signal ? { signal } : {}),
      round,
    });

    let oracleTampered = false;
    if (oraclePolicy !== false && !signal?.aborted) {
      const report = await detectOracleTampering({
        cwd,
        policy: oraclePolicy,
        ...(params.baseRef ? { baseRef: params.baseRef } : {}),
        ...(config.protectedTestPatterns ? { extraPatterns: config.protectedTestPatterns } : {}),
        ...(baseline ? { baseline } : {}),
      });
      if (report.tampered) {
        oracleTampered = true;
        anyOracleTampered = true;
        attempt.oracleTampered = true;
        attempt.tamperedFiles = [...report.tamperedFiles];
        for (const file of report.tamperedFiles) {
          allTamperedFiles.add(file);
        }
        if (report.reason) {
          attempt.outputTail = attempt.outputTail
            ? `${attempt.outputTail}\n${report.reason}`
            : report.reason;
        }
      }
    }

    attempts.push(attempt);
    onAttempt?.(attempt);

    if (signal?.aborted) {
      outcome = stepDaemonVerifyGate(maxFixRounds, state, { type: "Abort" });
      state = outcome.next;
      break;
    }

    outcome = stepDaemonVerifyGate(maxFixRounds, state, {
      type: "Evaluate",
      hasVerify: true,
      passed: attempt.passed,
      oracleTampered,
    });
    state = outcome.next;

    if (outcome.action === "DispatchFix") {
      if (!requestFix) {
        outcome = stepDaemonVerifyGate(maxFixRounds, state, { type: "Abort" });
        state = outcome.next;
        break;
      }
      const prompt = formatVerifyRepairPrompt(attempt, state.fixRounds, maxFixRounds);
      let fixed = false;
      try {
        fixed = await requestFix(prompt, attempt, state.fixRounds);
      } catch {
        fixed = false;
      }
      if (!fixed || signal?.aborted) {
        outcome = stepDaemonVerifyGate(maxFixRounds, state, { type: "Abort" });
        state = outcome.next;
        break;
      }
      outcome = stepDaemonVerifyGate(maxFixRounds, state, { type: "RepairDone" });
      state = outcome.next;
    }
  }

  return {
    command: config.command,
    passed: state.phase === "Passed",
    attempts,
    fixRoundsUsed: state.fixRounds,
    maxFixRounds,
    finalPhase: state.phase,
    ...(anyOracleTampered
      ? { oracleTampered: true, tamperedFiles: [...allTamperedFiles].sort() }
      : {}),
  };
}

export async function recordPipelineObservations(params: {
  cwd: string;
  agentDir?: string;
  pipeline: CodingPipelineSettlement;
  sessionId?: string;
}): Promise<void> {
  try {
    const { recordAutoObservation } = await import("../memory/observations.js");
    const agentDir = params.agentDir ?? resolveAgentDir();
    const verify = params.pipeline.verify;
    if (verify?.passed && verify.fixRoundsUsed > 0) {
      const firstFail = verify.attempts.find((attempt) => !attempt.passed);
      const snippet = firstFail?.outputTail.trim().slice(-240);
      recordAutoObservation({
        agentDir,
        cwd: params.cwd,
        kind: "pattern",
        scope: "project",
        content: `Verify command "${verify.command}" passed after ${verify.fixRoundsUsed} repair round(s). Initial failure: ${snippet || `exit ${firstFail?.exitCode ?? 1}`}`,
        tags: ["pipeline", "verify-recovery"],
        ...(params.sessionId ? { sourceSessionId: params.sessionId } : {}),
      });
    }
    const tamperedFiles = [
      ...new Set([
        ...(verify?.tamperedFiles ?? []),
        ...(verify?.attempts.flatMap((attempt) => attempt.tamperedFiles ?? []) ?? []),
      ]),
    ].sort();
    const oracleTampered = Boolean(
      verify?.oracleTampered || verify?.attempts.some((attempt) => attempt.oracleTampered),
    );
    if (verify && oracleTampered) {
      recordAutoObservation({
        agentDir,
        cwd: params.cwd,
        kind: "correction",
        scope: "project",
        content: `Oracle tamper guard rejected verification for "${verify.command}" due to protected test changes (${tamperedFiles.slice(0, 8).join(", ") || "protected test files"}). Fix source code instead of altering tests.`,
        tags: ["pipeline", "oracle-tamper"],
        ...(params.sessionId ? { sourceSessionId: params.sessionId } : {}),
      });
    }
    const merge = params.pipeline.merge;
    if (merge?.parked && merge.parkReason === "conflicts") {
      recordAutoObservation({
        agentDir,
        cwd: params.cwd,
        kind: "fact",
        scope: "project",
        content: `Worktree merge from ${merge.branch} into ${merge.targetBranch} parked due to conflicts: ${(merge.conflicts ?? []).slice(0, 8).join(", ") || "unknown files"}`,
        tags: ["pipeline", "merge-conflict"],
        ...(params.sessionId ? { sourceSessionId: params.sessionId } : {}),
      });
    }
    const parkReason: string | undefined = merge?.parkReason;
    if (merge?.parked && parkReason === "post_merge_verify_failed") {
      recordAutoObservation({
        agentDir,
        cwd: params.cwd,
        kind: "fact",
        scope: "project",
        content: `Worktree merge from ${merge.branch} into ${merge.targetBranch} parked because post-merge verification failed.`,
        tags: ["pipeline", "post-merge-verify-failed"],
        ...(params.sessionId ? { sourceSessionId: params.sessionId } : {}),
      });
    }
  } catch {
    // Non-fatal observation persistence failure should never break agent settlement.
  }
}
