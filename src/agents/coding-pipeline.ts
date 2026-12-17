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
  clampInt,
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
  CodingPipelineVerifyInput,
  CodingPipelineVerifyResult,
} from "./types.js";
import type {
  CodingPipelineVerifyAttempt,
  VerifyOraclePolicy,
  VerifySandboxMode,
} from "../core/verify-types.js";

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
  autoRebase?: boolean;
}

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
      autoRebase: defaults.autoRebase ?? true,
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
      autoRebase: input.autoRebase ?? defaults.autoRebase ?? true,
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

const MAX_DIAGNOSTIC_CHARS = 240;
const DEFAULT_MAX_DIAGNOSTICS = 12;
const MAX_DIAGNOSTICS_SECTION_CHARS = 1_400;
const MAX_CHANGED_FILES_SECTION_CHARS = 360;
const MAX_CHANGED_FILES_LISTED = 12;
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const TSC_PAREN_RE = /^(\S[^()]*?)\((\d+),(\d+)\):\s*error\s+(.+)$/;
const LOCATED_ERROR_RE =
  /^([^\s:()][^\s:()]*\.[A-Za-z0-9]+):(\d+)(?::(\d+))?\s*[:-]\s*(?:fatal\s+)?error\b[:\s]*(.*)$/i;
const GO_LINE_RE = /^(\.{0,2}\/?[^\s:()]+\.go):(\d+)(?::(\d+))?:\s+(\S.*)$/;
const RUST_HEAD_RE = /^(error(?:\[E\d+\])?):\s+(\S.*)$/;
const RUST_ARROW_RE = /^-->\s+(\S+?:\d+(?::\d+)?)\s*$/;
const PYTEST_FAILED_RE = /^(FAILED|ERROR)\s+(\S+)(?:\s+-\s+(.*))?$/;
const PYTEST_LINE_RE = /^(\S+\.py):(\d+):\s+(\S.*)$/;
const JS_FAIL_RE = /^(?:FAIL|×|✗|✕)\s+(\S.*)$/;
const JEST_BULLET_RE = /^●\s+(?!Console\b)(\S.*)$/;
const JS_LOCATION_RE = /^❯\s+(\S+\.[A-Za-z0-9]+:\d+(?::\d+)?)\s*$/;
const JS_ERROR_RE = /^((?:Assertion|Type|Reference|Syntax|Range)?Error):\s+(\S.*)$/;

const capDiagnostic = (text: string): string => {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_DIAGNOSTIC_CHARS
    ? `${collapsed.slice(0, MAX_DIAGNOSTIC_CHARS - 1)}…`
    : collapsed;
};

const diagnosticKey = (diagnostic: string): string =>
  diagnostic.replace(/:\d+(?::\d+)?(?=[:\s]|$)/g, "").toLowerCase();

/**
 * Extract high-signal diagnostics (file:line errors and failing test names) from
 * verify output of tsc, vitest/jest, rustc, go, pytest, or generic `path:line: error` tools.
 * Located diagnostics rank before failing-test and bare error lines; each is length-capped
 * and duplicates collapse.
 */
export function extractVerifyDiagnostics(
  output: string,
  maxItems = DEFAULT_MAX_DIAGNOSTICS,
): string[] {
  const limit = Number.isFinite(maxItems) ? Math.max(0, Math.floor(maxItems)) : DEFAULT_MAX_DIAGNOSTICS;
  if (limit === 0 || !output) return [];
  const located: string[] = [];
  const summary: string[] = [];
  const seen = new Set<string>();
  const push = (bucket: string[], text: string): void => {
    const capped = capDiagnostic(text);
    if (!capped || seen.has(capped)) return;
    seen.add(capped);
    bucket.push(capped);
  };

  let pendingRust: string | undefined;
  for (const rawLine of output.replace(ANSI_PATTERN, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (pendingRust) {
      const arrow = RUST_ARROW_RE.exec(line);
      if (arrow) {
        push(located, `${arrow[1]}: ${pendingRust}`);
        pendingRust = undefined;
        continue;
      }
    }
    const rust = RUST_HEAD_RE.exec(line);
    if (rust && !/^aborting due to|^could not compile/.test(rust[2]!)) {
      pendingRust = `${rust[1]}: ${rust[2]}`;
      continue;
    }

    const tscParen = TSC_PAREN_RE.exec(line);
    if (tscParen) {
      push(located, `${tscParen[1]}:${tscParen[2]}:${tscParen[3]}: error ${tscParen[4]}`);
      continue;
    }
    const pyFailed = PYTEST_FAILED_RE.exec(line);
    if (pyFailed) {
      push(summary, `${pyFailed[1]} ${pyFailed[2]}${pyFailed[3] ? ` - ${pyFailed[3]}` : ""}`);
      continue;
    }
    const pyLine = PYTEST_LINE_RE.exec(line);
    if (pyLine && /(?:Error|Exception|Failed|Exit)\b/.test(pyLine[3]!)) {
      push(located, `${pyLine[1]}:${pyLine[2]}: ${pyLine[3]}`);
      continue;
    }
    const located1 = LOCATED_ERROR_RE.exec(line);
    if (located1) {
      const loc = `${located1[1]}:${located1[2]}${located1[3] ? `:${located1[3]}` : ""}`;
      push(located, `${loc}: error${located1[4] ? ` ${located1[4]}` : ""}`);
      continue;
    }
    const go = GO_LINE_RE.exec(line);
    if (go) {
      const loc = `${go[1]}:${go[2]}${go[3] ? `:${go[3]}` : ""}`;
      push(located, `${loc}: ${go[4]}`);
      continue;
    }
    const jsLoc = JS_LOCATION_RE.exec(line);
    if (jsLoc) {
      push(located, jsLoc[1]!);
      continue;
    }
    if (/^--- FAIL:\s+\S+/.test(line)) {
      push(summary, line);
      continue;
    }
    const jsFail = JS_FAIL_RE.exec(line);
    if (jsFail) {
      push(summary, `FAIL ${jsFail[1]}`);
      continue;
    }
    const jest = JEST_BULLET_RE.exec(line);
    if (jest) {
      push(summary, `FAIL ${jest[1]}`);
      continue;
    }
    const jsErr = JS_ERROR_RE.exec(line);
    if (jsErr) {
      push(summary, `${jsErr[1]}: ${jsErr[2]}`);
    }
  }
  return [...located, ...summary].slice(0, limit);
}

export interface VerifyRepairPromptOptions {
  /** Diagnostics from the prior failed round; matches are flagged as repeated. */
  previousDiagnostics?: readonly string[];
  /** Files the agent has changed so far, to focus the repair. */
  changedFiles?: readonly string[];
}

const boundedSection = (title: string, items: readonly string[], maxChars: number): string => {
  const lines: string[] = [];
  let used = title.length;
  for (const item of items) {
    if (used + item.length + 1 > maxChars) {
      lines.push(`- (+${items.length - lines.length} more)`);
      break;
    }
    lines.push(`- ${item}`);
    used += item.length + 3;
  }
  return `${title}\n${lines.join("\n")}`;
};

export function formatVerifyRepairPrompt(
  attempt: CodingPipelineVerifyAttempt,
  round: number,
  maxFixRounds: number,
  options: VerifyRepairPromptOptions = {},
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

  const sections: string[] = [];
  const diagnostics = attempt.diagnostics ?? extractVerifyDiagnostics(attempt.outputTail);
  if (diagnostics.length > 0) {
    const previous = new Set((options.previousDiagnostics ?? []).map(diagnosticKey));
    let repeated = 0;
    const items = diagnostics.map((diagnostic) => {
      if (!previous.has(diagnosticKey(diagnostic))) return diagnostic;
      repeated += 1;
      return `${diagnostic} [REPEATED: still failing after the previous fix]`;
    });
    const title =
      repeated > 0
        ? `Diagnostics (${diagnostics.length}, ${repeated} repeated from the previous round - change your approach for those):`
        : `Diagnostics (${diagnostics.length}):`;
    sections.push(boundedSection(title, items, MAX_DIAGNOSTICS_SECTION_CHARS));
  }
  const changedFiles = [...new Set(options.changedFiles ?? [])].filter(Boolean);
  if (changedFiles.length > 0) {
    const listed = changedFiles.slice(0, MAX_CHANGED_FILES_LISTED);
    let text = listed.join(", ");
    if (text.length > MAX_CHANGED_FILES_SECTION_CHARS) {
      text = `${text.slice(0, MAX_CHANGED_FILES_SECTION_CHARS - 1)}…`;
    } else if (changedFiles.length > listed.length) {
      text += `, (+${changedFiles.length - listed.length} more)`;
    }
    sections.push(`Files you changed so far: ${text}`);
  }

  const head = sections.length > 0 ? `${header}\n\n${sections.join("\n\n")}` : header;
  const tailBudget = Math.max(200, MAX_REPAIR_PROMPT_CHARS - head.length - 32);
  const tail =
    attempt.outputTail.length <= tailBudget
      ? attempt.outputTail
      : `...\n${attempt.outputTail.slice(-(tailBudget - 4))}`;
  const full = `${head}\n\nOutput tail:\n${tail || "(no output)"}`;
  return full.length <= MAX_REPAIR_PROMPT_CHARS ? full : full.slice(0, MAX_REPAIR_PROMPT_CHARS);
}

/** Best-effort list of files modified in the working tree; empty outside git or on failure. */
async function listChangedFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    return stdout
      .split(/\r?\n/)
      .filter((line) => line.length > 3)
      .map((line) => line.slice(3).split(" -> ").pop()!.trim().replace(/^"|"$/g, ""))
      .filter(Boolean)
      .slice(0, 50);
  } catch {
    return [];
  }
}

/** Serializable verify-loop progress handed to `onCheckpoint` and accepted back as `resume`. */
export interface VerifyFixLoopCheckpointState {
  phase: VerifiedVerifyGateState["phase"];
  fixRounds: number;
  attempts: CodingPipelineVerifyAttempt[];
  tamperedFiles?: string[];
  oracleTampered?: boolean;
  /** Repair round whose repair turn was dispatched (set while Repairing). */
  activeRepairRound?: number;
  /** Repair round whose repair turn already finished (set while Repairing). */
  repairTurnDoneRound?: number;
}

export interface VerifyFixLoopResume {
  phase: string;
  fixRounds: number;
  attempts: readonly unknown[];
  tamperedFiles?: readonly string[];
  oracleTampered?: boolean;
  activeRepairRound?: number;
  repairTurnDoneRound?: number;
  /** Original oracle baseline; never re-captured on resume. */
  baseline?: OracleBaselineSnapshot;
}

const VERIFY_GATE_PHASES: readonly string[] = ["Idle", "Verifying", "Repairing", "Passed", "Failed"];

export async function runVerifyFixLoop(params: {
  cwd: string;
  config: ResolvedVerifyConfig;
  baseRef?: string;
  baseline?: OracleBaselineSnapshot;
  requestFix?: (prompt: string, attempt: CodingPipelineVerifyAttempt, round: number) => Promise<boolean>;
  signal?: AbortSignal;
  onAttempt?: (attempt: CodingPipelineVerifyAttempt) => void;
  /** Resume a crashed loop from a persisted checkpoint instead of starting from Idle. */
  resume?: VerifyFixLoopResume;
  /** Called after every state change; failures are swallowed. Not called on abort. */
  onCheckpoint?: (state: VerifyFixLoopCheckpointState) => void | Promise<void>;
}): Promise<CodingPipelineVerifyResult> {
  const { cwd, config, requestFix, signal, onAttempt, resume, onCheckpoint } = params;
  const maxFixRounds = config.maxFixRounds;
  const oraclePolicy: VerifyOraclePolicy = config.protectTests ?? "existing";
  let baseline = resume?.baseline ?? params.baseline;
  if (baseline === undefined && oraclePolicy !== false && !resume) {
    baseline = await captureOracleBaseline(cwd, {
      ...(config.protectedTestPatterns ? { extraPatterns: config.protectedTestPatterns } : {}),
    });
  }

  const attempts: CodingPipelineVerifyAttempt[] = [];
  const allTamperedFiles = new Set<string>();
  let anyOracleTampered = false;
  let state: VerifiedVerifyGateState = { phase: "Idle", fixRounds: 0 };
  let resumePhase: VerifiedVerifyGateState["phase"] = "Idle";
  if (resume) {
    for (const raw of resume.attempts) attempts.push(raw as CodingPipelineVerifyAttempt);
    for (const file of resume.tamperedFiles ?? []) allTamperedFiles.add(file);
    for (const attempt of attempts) {
      for (const file of attempt.tamperedFiles ?? []) allTamperedFiles.add(file);
      if (attempt.oracleTampered) anyOracleTampered = true;
    }
    if (resume.oracleTampered) anyOracleTampered = true;
    if (VERIFY_GATE_PHASES.includes(resume.phase) && resume.phase !== "Idle") {
      resumePhase = resume.phase as VerifiedVerifyGateState["phase"];
      // Repairing with no attempt to repair from degrades to a fresh verify.
      if (resumePhase === "Repairing" && attempts.length === 0) resumePhase = "Verifying";
      state = { phase: resumePhase, fixRounds: resume.fixRounds };
    }
  }

  const emit = async (extra: {
    activeRepairRound?: number;
    repairTurnDoneRound?: number;
  } = {}): Promise<void> => {
    if (!onCheckpoint) return;
    try {
      await onCheckpoint({
        phase: state.phase,
        fixRounds: state.fixRounds,
        attempts: attempts.slice(),
        ...(allTamperedFiles.size > 0 ? { tamperedFiles: [...allTamperedFiles].sort() } : {}),
        ...(anyOracleTampered ? { oracleTampered: true } : {}),
        ...extra,
      });
    } catch {
      // Checkpoint persistence is best effort and must not break verification.
    }
  };

  let outcome: ReturnType<typeof stepDaemonVerifyGate>;
  if (state.phase === "Idle") {
    outcome = stepDaemonVerifyGate(maxFixRounds, state, {
      type: "Evaluate",
      hasVerify: true,
      passed: false,
    });
    state = outcome.next;
  }

  /** Runs (or skips, when already done) one repair turn. Returns false when the loop must stop. */
  const repair = async (
    attempt: CodingPipelineVerifyAttempt,
    repairAlreadyDone: boolean,
  ): Promise<boolean> => {
    if (!repairAlreadyDone) {
      if (!requestFix) {
        outcome = stepDaemonVerifyGate(maxFixRounds, state, { type: "Abort" });
        state = outcome.next;
        return false;
      }
      const attemptIndex = attempts.lastIndexOf(attempt);
      const previousDiagnostics =
        attemptIndex > 0 ? attempts[attemptIndex - 1]?.diagnostics : undefined;
      const changedFiles = await listChangedFiles(cwd);
      const prompt = formatVerifyRepairPrompt(attempt, state.fixRounds, maxFixRounds, {
        ...(previousDiagnostics ? { previousDiagnostics } : {}),
        ...(changedFiles.length > 0 ? { changedFiles } : {}),
      });
      let fixed = false;
      try {
        fixed = await requestFix(prompt, attempt, state.fixRounds);
      } catch {
        fixed = false;
      }
      if (!fixed || signal?.aborted) {
        outcome = stepDaemonVerifyGate(maxFixRounds, state, { type: "Abort" });
        state = outcome.next;
        return false;
      }
      await emit({ activeRepairRound: state.fixRounds, repairTurnDoneRound: state.fixRounds });
    }
    outcome = stepDaemonVerifyGate(maxFixRounds, state, { type: "RepairDone" });
    state = outcome.next;
    await emit();
    return true;
  };

  if (resumePhase === "Repairing") {
    const lastAttempt = attempts[attempts.length - 1]!;
    await repair(lastAttempt, resume?.repairTurnDoneRound === state.fixRounds);
  }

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

    if (!attempt.passed) {
      const diagnostics = extractVerifyDiagnostics(attempt.outputTail);
      if (diagnostics.length > 0) attempt.diagnostics = diagnostics;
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
    await emit(state.phase === "Repairing" ? { activeRepairRound: state.fixRounds } : {});

    if (outcome.action === "DispatchFix") {
      if (!(await repair(attempt, false))) break;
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
    const { MAX_OBSERVATION_CHARS, recordAutoObservation } = await import("../memory/observations.js");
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
    if (verify && !verify.passed && !oracleTampered && verify.attempts.length > 0) {
      const lastFail = [...verify.attempts].reverse().find((attempt) => !attempt.passed);
      const diagnostics =
        lastFail?.diagnostics ?? extractVerifyDiagnostics(lastFail?.outputTail ?? "");
      const lead = `Verify command "${verify.command}" failed (exit ${lastFail?.exitCode ?? 1}) after ${verify.fixRoundsUsed} repair round(s).`;
      const parts: string[] = [];
      let used = lead.length + " Top diagnostics: ".length;
      for (const diagnostic of diagnostics) {
        if (used + diagnostic.length + 2 > MAX_OBSERVATION_CHARS) break;
        parts.push(diagnostic);
        used += diagnostic.length + 2;
      }
      const snippet = lastFail?.outputTail.trim().slice(-240);
      const detail =
        parts.length > 0
          ? ` Top diagnostics: ${parts.join("; ")}`
          : snippet
            ? ` Last output: ${snippet}`
            : "";
      recordAutoObservation({
        agentDir,
        cwd: params.cwd,
        kind: "fact",
        scope: "project",
        content: `${lead}${detail}`.slice(0, MAX_OBSERVATION_CHARS),
        tags: ["pipeline", "verify-failed"],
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
