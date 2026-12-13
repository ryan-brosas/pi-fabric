import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  stepDaemonVerifyGate,
  type VerifiedVerifyGateState,
} from "../verified/daemon.js";
import { resolveAgentDir } from "../core/agent-dir.js";

export { stepDaemonVerifyGate };
import type { AgentWorktreeMergeStrategy } from "./worktree-manager.js";
import type {
  CodingPipelineAutoMergeConfig,
  CodingPipelineAutoMergeInput,
  CodingPipelineSettlement,
  CodingPipelineVerifyAttempt,
  CodingPipelineVerifyInput,
  CodingPipelineVerifyResult,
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
}

export interface CodingPipelineDefaults {
  defaultVerifyCommand?: string;
  maxFixRounds?: number;
  verifyTimeoutMs?: number;
  strategy?: AgentWorktreeMergeStrategy;
  parkOnDirtyParent?: boolean;
}

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
};

const appendRollingTail = (current: string, chunk: string, maxChars: number): string => {
  if (!chunk) return current;
  const combined = current + chunk;
  return combined.length <= maxChars ? combined : combined.slice(-maxChars);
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
    };
  }
  if (typeof input === "object" && input !== null) {
    return {
      enabled: true,
      ...(input.strategy ?? defaults.strategy ? { strategy: input.strategy ?? defaults.strategy } : {}),
      ...(input.cleanup !== undefined ? { cleanup: input.cleanup } : {}),
      ...(input.deleteBranch !== undefined ? { deleteBranch: input.deleteBranch } : {}),
      parkOnDirtyParent: input.parkOnDirtyParent ?? defaults.parkOnDirtyParent ?? true,
      ...(input.commitMessage !== undefined ? { commitMessage: input.commitMessage } : {}),
    };
  }
  throw new Error("Invalid autoMerge configuration");
}

export async function runVerifyCommand(
  cwd: string,
  command: string,
  options: { timeoutMs?: number; maxOutputChars?: number; signal?: AbortSignal; round?: number } = {},
): Promise<CodingPipelineVerifyAttempt> {
  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_VERIFY_TIMEOUT_MS, MIN_VERIFY_TIMEOUT_MS, MAX_VERIFY_TIMEOUT_MS);
  const maxOutputChars = clampInt(options.maxOutputChars, DEFAULT_VERIFY_OUTPUT_CHARS, MIN_VERIFY_OUTPUT_CHARS, MAX_VERIFY_OUTPUT_CHARS);
  const round = options.round ?? 1;
  const startedAt = Date.now();

  if (options.signal?.aborted) {
    return {
      round,
      command,
      exitCode: 130,
      passed: false,
      durationMs: 0,
      outputTail: "Verification aborted before start",
    };
  }

  return new Promise<CodingPipelineVerifyAttempt>((resolve) => {
    const isWin = process.platform === "win32";
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: !isWin,
      windowsHide: isWin,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    let outputTail = "";
    let timedOut = false;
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
      const exitCode = timedOut ? 124 : (code ?? 1);
      resolve({
        round,
        command,
        exitCode,
        passed: exitCode === 0 && !timedOut && !options.signal?.aborted,
        durationMs: Math.max(0, Date.now() - startedAt),
        outputTail: outputTail.trim(),
        ...(timedOut ? { timedOut: true } : {}),
      });
    };

    child.once("error", (error) => {
      outputTail = appendRollingTail(outputTail, `\n${error.message}`, maxOutputChars);
      finish(1);
    });
    child.once("close", (code) => finish(code));
  });
}

export function formatVerifyRepairPrompt(
  attempt: CodingPipelineVerifyAttempt,
  round: number,
  maxFixRounds: number,
): string {
  const header = [
    `Verification failed (repair round ${round}/${maxFixRounds}). Fix the root cause cleanly and stop when ready to re-verify.`,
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
  requestFix?: (prompt: string, attempt: CodingPipelineVerifyAttempt, round: number) => Promise<boolean>;
  signal?: AbortSignal;
  onAttempt?: (attempt: CodingPipelineVerifyAttempt) => void;
}): Promise<CodingPipelineVerifyResult> {
  const { cwd, config, requestFix, signal, onAttempt } = params;
  const maxFixRounds = config.maxFixRounds;
  let state: VerifiedVerifyGateState = { phase: "Idle", fixRounds: 0 };
  const attempts: CodingPipelineVerifyAttempt[] = [];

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
      ...(signal ? { signal } : {}),
      round,
    });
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
    if (params.pipeline.verify?.passed && params.pipeline.verify.fixRoundsUsed > 0) {
      const firstFail = params.pipeline.verify.attempts.find((attempt) => !attempt.passed);
      const snippet = firstFail?.outputTail.trim().slice(-240);
      recordAutoObservation({
        agentDir,
        cwd: params.cwd,
        kind: "pattern",
        scope: "project",
        content: `Verify command "${params.pipeline.verify.command}" passed after ${params.pipeline.verify.fixRoundsUsed} repair round(s). Initial failure: ${snippet || `exit ${firstFail?.exitCode ?? 1}`}`,
        tags: ["pipeline", "verify-recovery"],
        ...(params.sessionId ? { sourceSessionId: params.sessionId } : {}),
      });
    }
    if (params.pipeline.merge?.parked && params.pipeline.merge.parkReason === "conflicts") {
      recordAutoObservation({
        agentDir,
        cwd: params.cwd,
        kind: "fact",
        scope: "project",
        content: `Worktree merge from ${params.pipeline.merge.branch} into ${params.pipeline.merge.targetBranch} parked due to conflicts: ${(params.pipeline.merge.conflicts ?? []).slice(0, 8).join(", ") || "unknown files"}`,
        tags: ["pipeline", "merge-conflict"],
        ...(params.sessionId ? { sourceSessionId: params.sessionId } : {}),
      });
    }
  } catch {
    // Non-fatal observation persistence failure should never break agent settlement.
  }
}
