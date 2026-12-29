import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decideDaemonMergeAutoRebase, decideDaemonMergeQueue } from "../verified/daemon.js";
import { addCloneFirstWorktree, removeWorktree, worktreeRollbackError } from "./clone-first-worktree.js";
import {
  addOvnfsWorktree,
  fetchCommitFromGitRoot,
  ovnfsCheckoutName,
  preserveOvnfsBranch,
  removeOvnfsWorktree,
  resolveWorktreeBackend,
  type ResolvedWorktreeBackend,
  type WorktreeBackend,
} from "./ovnfs-worktree.js";
import { executeFile } from "./transports/process-utils.js";
import type { CodingPipelineVerifyAttempt, VerifySandboxMode } from "../core/verify-types.js";
import { executeVerifyProcess } from "./verify-security.js";
import {
  assertWorktreeNotDockerMounted,
  probeDockerBindMounts,
  type DockerBindMountProbe,
} from "./worktree-mount-guard.js";
import { assertWorktreePathSafe, fabricWorktreePath } from "./worktree-paths.js";

export type WorktreeCleanupPolicy = "manual" | "on-close" | "on-settle";

export interface WorktreeManagerOptions {
  dockerMountProbe?: DockerBindMountProbe;
}

export interface WorktreeLease {
  gitRoot: string;
  path: string;
  /** Effective child cwd inside the generated worktree. */
  cwd: string;
  branch: string;
  /** Commit the worktree branch started from. */
  baseRef?: string;
  /** Backend that created this worktree; absent in legacy leases means "git". */
  backend?: ResolvedWorktreeBackend;
  /** ovnfs checkout name when backend === "ovnfs". */
  ovnfsName?: string;
}

/** Settlement snapshot of a generated worktree. */
export interface AgentWorktreeResult {
  path: string;
  branch?: string;
  baseRef?: string;
  /** Sorted repository-relative paths, at most MAX_CHANGED_FILES. */
  changedFiles: string[];
  diffstat: { files: number; insertions: number; deletions: number };
  kept: boolean;
  diffError?: string;
}

/** Detailed diff output for an active worktree lease. */
export interface AgentWorktreeDiffResult {
  path: string;
  branch?: string;
  baseRef?: string;
  stat: string;
  patch: string;
  changedFiles: string[];
  untrackedFiles: string[];
  truncated: boolean;
}

/** Strategy and outcome for merging a child worktree branch into target HEAD. */
export type AgentWorktreeMergeStrategy = "ff-only" | "merge" | "squash";

export interface AgentWorktreeMergeVerifyOptions {
  command: string;
  timeoutMs?: number;
  maxOutputChars?: number;
  sandbox?: VerifySandboxMode;
  allowNetwork?: boolean;
  envAllowlist?: string[];
  signal?: AbortSignal;
}

export interface AgentWorktreeMergeResult {
  merged: boolean;
  strategy: AgentWorktreeMergeStrategy;
  gitRoot?: string;
  branch: string;
  targetBranch: string;
  targetHead?: string;
  conflicts?: string[];
  cleanedUp?: boolean;
  dryRun?: boolean;
  parked?: boolean;
  parkReason?: "dirty_parent" | "conflicts" | "diverged" | "post_merge_verify_failed";
  patch?: string;
  committed?: boolean;
  commitSha?: string;
  postMergeVerify?: CodingPipelineVerifyAttempt;
  rebased?: boolean;
  rebasedOnto?: string;
}

export interface AgentWorktreeCommitResult {
  committed: boolean;
  sha?: string;
  changedFiles: string[];
}

const MAX_CHANGED_FILES = 500;
const GIT_SUMMARY_TIMEOUT_MS = 15_000;
const MAX_COUNTED_BYTES = 1024 * 1024;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const SETUP_OUTPUT_TAIL_CHARS = 2_000;
const DEFAULT_DIFF_MAX_CHARS = 60_000;
const MIN_DIFF_MAX_CHARS = 1_000;
const MAX_DIFF_MAX_CHARS = 500_000;
const REBASE_TIMEOUT_MS = 120_000;
const MERGE_TRIAL_PREFIX = "pf-merge-gate-";
const DEFAULT_MERGE_TRIAL_MAX_AGE_MS = 10 * 60_000;

/**
 * Best-effort removal of stale `pf-merge-gate-*` trial worktrees left by crashed
 * merges. Only directories older than `maxAgeMs` are removed so live merges are
 * never touched; then `git worktree prune` drops dangling registrations.
 * Never throws.
 */
export const pruneStaleMergeTrialWorktrees = async (
  gitRoots: readonly string[],
  options: { tmpDir?: string; maxAgeMs?: number; now?: number } = {},
): Promise<{ removedDirs: number; prunedRepos: number }> => {
  let removedDirs = 0;
  let prunedRepos = 0;
  try {
    const tmpDir = options.tmpDir ?? os.tmpdir();
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_MERGE_TRIAL_MAX_AGE_MS;
    const now = options.now ?? Date.now();
    try {
      for (const entry of fs.readdirSync(tmpDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith(MERGE_TRIAL_PREFIX)) continue;
        const dir = path.join(tmpDir, entry.name);
        try {
          if (now - fs.lstatSync(dir).mtimeMs <= maxAgeMs) continue;
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          if (!fs.existsSync(dir)) removedDirs++;
        } catch {
          // Best effort.
        }
      }
    } catch {
      // Unreadable tmp dir: nothing to remove.
    }
    const roots = new Set<string>();
    for (const root of gitRoots) {
      try {
        if (root && fs.existsSync(root)) roots.add(fs.realpathSync(root));
      } catch {
        // Skip unresolvable roots.
      }
    }
    for (const root of roots) {
      try {
        await executeFile("git", ["worktree", "prune"], { cwd: root, timeoutMs: GIT_SUMMARY_TIMEOUT_MS });
        prunedRepos++;
      } catch {
        // Not a git repo or git unavailable.
      }
    }
  } catch {
    // Best effort, never throws.
  }
  return { removedDirs, prunedRepos };
};

const parseMergeTreeConflicts = (output: string): string[] => {
  const conflicts = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const conflictMatch = /^CONFLICT\s*\([^)]+\):\s*(?:Merge conflict in\s+(.+)|.*?\bin\s+(.+))$/.exec(trimmed);
    if (conflictMatch) {
      const target = (conflictMatch[1] ?? conflictMatch[2] ?? "").trim();
      conflicts.add(target || trimmed);
      continue;
    }
    const indexMatch = /^[0-9]{6}\s+[0-9a-f]+\s+[1-3]\t(.+)$/.exec(trimmed);
    if (indexMatch?.[1]) {
      conflicts.add(indexMatch[1].trim());
    }
  }
  return [...conflicts];
};

const isUnknownOptionError = (error: unknown): boolean => {
  const err = error as { code?: unknown; stderr?: unknown; message?: unknown };
  const text = `${String(err.stderr ?? "")} ${String(err.message ?? "")}`.toLowerCase();
  return err.code === 129 || text.includes("unknown option") || text.includes("unrecognized argument");
};

// Untracked text files count as insertions; binary or large files count as 0.
const countLines = (file: string): number => {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_COUNTED_BYTES) return 0;
    const content = fs.readFileSync(file);
    if (content.length === 0 || content.includes(0)) return 0;
    let lines = 0;
    for (const byte of content) if (byte === 0x0a) lines++;
    return content[content.length - 1] === 0x0a ? lines : lines + 1;
  } catch {
    return 0;
  }
};

const safeLabel = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30) || "agent";

const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

const worktreePrefixParts = (prefix: string): string[] | undefined => {
  const parts = prefix.split(/[\\/]+/).filter(Boolean);
  return parts.every((part) => part !== "." && part !== "..") ? parts : undefined;
};

export class WorktreeManager {
  readonly #leases = new Map<string, WorktreeLease>();
  readonly #cleaning = new Map<string, Promise<unknown>>();
  readonly #mergeQueues = new Map<string, Promise<unknown>>();
  readonly #dockerMountProbe: DockerBindMountProbe;

  constructor(options: WorktreeManagerOptions = {}) {
    this.#dockerMountProbe = options.dockerMountProbe ?? probeDockerBindMounts;
  }

  pruneStaleMergeTrialWorktrees(
    gitRoots: readonly string[],
    options: { tmpDir?: string; maxAgeMs?: number; now?: number } = {},
  ): Promise<{ removedDirs: number; prunedRepos: number }> {
    return pruneStaleMergeTrialWorktrees(gitRoots, options);
  }

  rehydrateLease(id: string, lease: WorktreeLease): WorktreeLease | undefined {
    const existing = this.#leases.get(id);
    if (existing) return existing;
    if (!fs.existsSync(lease.path)) return undefined;
    const copy: WorktreeLease = { ...lease };
    this.#leases.set(id, copy);
    return copy;
  }

  async #gitIdentityPrefix(cwd: string): Promise<string[]> {
    const prefix: string[] = [];
    const readConfig = async (key: string): Promise<string> =>
      executeFile("git", ["config", "--get", key], { cwd, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })
        .then((r) => r.stdout.trim(), () => "");
    if (!(await readConfig("user.name"))) prefix.push("-c", "user.name=pi-fabric");
    if (!(await readConfig("user.email"))) prefix.push("-c", "user.email=pi-fabric@local");
    return prefix;
  }

  async #runGitMerge(
    cwd: string,
    identity: string[],
    strategy: AgentWorktreeMergeStrategy,
    branch: string,
    commitMessage?: string,
  ): Promise<void> {
    if (strategy === "ff-only") {
      await executeFile("git", ["merge", "--ff-only", branch], {
        cwd,
        timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
      });
      return;
    }
    if (strategy === "merge") {
      const args = commitMessage
        ? [...identity, "merge", "-m", commitMessage, branch]
        : [...identity, "merge", "--no-edit", branch];
      await executeFile("git", args, { cwd, timeoutMs: GIT_SUMMARY_TIMEOUT_MS });
      return;
    }
    await executeFile("git", ["merge", "--squash", branch], {
      cwd,
      timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
    });
    let hasStagedChanges = false;
    try {
      await executeFile("git", ["diff", "--cached", "--quiet"], {
        cwd,
        timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
      });
    } catch (error) {
      const err = error as { code?: unknown };
      if (err.code === 1) hasStagedChanges = true;
      else throw error;
    }
    if (hasStagedChanges) {
      await executeFile(
        "git",
        [...identity, "commit", "-m", commitMessage ?? `Squash merge ${branch}`],
        { cwd, timeoutMs: GIT_SUMMARY_TIMEOUT_MS },
      );
    }
  }

  #enqueueMerge<T>(gitRoot: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#mergeQueues.get(gitRoot) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#mergeQueues.set(gitRoot, tail);
    void tail.finally(() => {
      if (this.#mergeQueues.get(gitRoot) === tail) {
        this.#mergeQueues.delete(gitRoot);
      }
    });
    return run;
  }

  /** Returns a per-sweep memoized wrapper over this manager's Docker bind-mount probe. */
  createSweepMountProbe(): DockerBindMountProbe {
    let cached: Promise<readonly string[]> | undefined;
    return () => (cached ??= this.#dockerMountProbe());
  }

  async create(
    id: string,
    cwd: string,
    name: string,
    preserveSourceSubdirectory = false,
    options: { root?: string; branch?: string; backend?: WorktreeBackend; startPoint?: string } = {},
  ): Promise<WorktreeLease> {
    let gitRoot: string;
    let sourcePrefix = "";
    try {
      const [root, prefix] = await Promise.all([
        executeFile("git", ["rev-parse", "--show-toplevel"], { cwd }),
        preserveSourceSubdirectory
          ? executeFile("git", ["rev-parse", "--show-prefix"], { cwd })
          : Promise.resolve({ stdout: "" }),
      ]);
      const output = root.stdout.trim();
      if (!output) throw new Error("Git did not return a worktree root");
      gitRoot = fs.realpathSync(output);
      sourcePrefix = prefix.stdout.trim();
    } catch (error) {
      const failure = error as Error & { stderr?: string };
      const detail = (failure.stderr?.trim() || failure.message || String(error)).split("\n", 1)[0]!.slice(0, 500);
      throw new Error(`Worktree isolation requires a Git repository: ${detail}`, { cause: error });
    }
    const safeId = /^[a-zA-Z0-9_:-]+$/.test(id) ? id.replaceAll(":", "-") : id;
    const id8 = id.includes(":")
      ? createHash("sha256").update(id).digest("hex").slice(0, 8)
      : safeId.slice(0, 8);
    const template = options.branch ?? "pi-fabric/{name}-{id8}";
    const values: Record<string, string> = { name: safeLabel(name), id: safeId, id8 };
    const branch = template.replace(/\{([^{}]+)\}/g, (token, key: string) => Object.hasOwn(values, key) ? values[key]! : token);
    if (/[{}]/.test(branch) || !branch || branch.startsWith("-")) {
      throw new Error("Invalid agents.worktree.branch template (use {name}, {id}, {id8})");
    }
    await executeFile("git", ["check-ref-format", "--branch", branch], { cwd: gitRoot });
    let startPoint = "HEAD";
    if (options.startPoint !== undefined && options.startPoint !== "HEAD") {
      const requested = options.startPoint.trim();
      if (!requested || requested.startsWith("-")) {
        throw new Error(`Invalid worktree startPoint: ${options.startPoint}`);
      }
      try {
        startPoint = (
          await executeFile("git", ["rev-parse", "--verify", `${requested}^{commit}`], {
            cwd: gitRoot,
            timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
          })
        ).stdout.trim();
      } catch (error) {
        throw new Error(`Worktree startPoint does not resolve to a commit: ${requested}`, { cause: error });
      }
      if (!startPoint) throw new Error(`Worktree startPoint does not resolve to a commit: ${requested}`);
    }
    const backend = await resolveWorktreeBackend(options.backend);
    let worktreePath: string;
    let ovnfsName: string | undefined;
    if (backend === "ovnfs") {
      ovnfsName = ovnfsCheckoutName(safeId, name);
      const created = await addOvnfsWorktree({
        gitRoot,
        checkoutName: ovnfsName,
        branch,
        startPoint,
      });
      worktreePath = created.path;
    } else {
      worktreePath = fabricWorktreePath(gitRoot, safeId, options.root);
      assertWorktreePathSafe(gitRoot, worktreePath);
      await addCloneFirstWorktree({
        gitRoot,
        dest: worktreePath,
        ...(options.root !== undefined ? { worktreeRoot: options.root } : {}),
        branch: { flag: "-b", name: branch },
        startPoint,
        dockerMountProbe: this.#dockerMountProbe,
      });
    }
    let canonicalWorktreePath: string;
    try {
      canonicalWorktreePath = fs.realpathSync(worktreePath);
    } catch (error) {
      try {
        if (backend === "ovnfs" && ovnfsName) {
          await assertWorktreeNotDockerMounted(worktreePath, this.#dockerMountProbe);
          await removeOvnfsWorktree(ovnfsName, { force: true });
        } else {
          await removeWorktree(gitRoot, worktreePath, branch, { dockerMountProbe: this.#dockerMountProbe });
        }
      } catch (cleanupError) {
        throw worktreeRollbackError(gitRoot, worktreePath, branch, error, cleanupError);
      }
      throw error;
    }
    const baseRef = await executeFile("git", ["rev-parse", "HEAD"], { cwd: worktreePath, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })
      .then((result) => result.stdout.trim() || undefined, () => undefined);
    const prefix = preserveSourceSubdirectory ? worktreePrefixParts(sourcePrefix) : undefined;
    let effectiveCwd = canonicalWorktreePath;
    if (prefix && prefix.length > 0) {
      // Git reports its own worktree-relative prefix with `/` on every platform.
      // This avoids comparing independently canonicalized Windows paths, whose
      // volume/casing representation can differ even for the same directory.
      const candidate = path.resolve(canonicalWorktreePath, ...prefix);
      try {
        const canonicalCandidate = fs.realpathSync(candidate);
        if (fs.statSync(canonicalCandidate).isDirectory() && isInside(canonicalWorktreePath, canonicalCandidate)) {
          effectiveCwd = canonicalCandidate;
        }
      } catch {
        // The selected subdirectory may be untracked or absent from HEAD;
        // use the valid worktree root in that case.
      }
    }
    const lease: WorktreeLease = {
      gitRoot,
      path: worktreePath,
      cwd: effectiveCwd,
      branch,
      ...(baseRef ? { baseRef } : {}),
      ...(backend === "ovnfs" ? { backend, ...(ovnfsName ? { ovnfsName } : {}) } : {}),
    };
    this.#leases.set(id, lease);
    return lease;
  }

  get(id: string): WorktreeLease | undefined {
    return this.#leases.get(id);
  }

  /** Run a setup command in the worktree root; failure throws with the output tail. */
  async setup(id: string, command: string): Promise<void> {
    const lease = this.#leases.get(id);
    if (!lease) throw new Error(`Unknown Fabric worktree: ${id}`);
    const isWin = process.platform === "win32";
    const comspec = isWin ? process.env.ComSpec || "cmd.exe" : undefined;
    const isCmd = isWin && /^(?:.*\\)?cmd(?:\.exe)?$/i.test(comspec!);
    const [file, args] = isWin
      ? [comspec!, isCmd ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command]]
      : ["/bin/sh", ["-c", command]];
    try {
      await executeFile(file, args, {
        cwd: lease.path,
        timeoutMs: SETUP_TIMEOUT_MS,
        ...(isCmd ? { windowsVerbatimArguments: true } : {}),
        ...(isWin ? { windowsHide: true } : {}),
      });
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string; code?: unknown; killed?: boolean };
      const output = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim();
      const tail = output.length > SETUP_OUTPUT_TAIL_CHARS ? `…${output.slice(-SETUP_OUTPUT_TAIL_CHARS)}` : output;
      const status = failure.killed ? "timed out" : `exited with ${String(failure.code ?? "an error")}`;
      throw new Error(`Worktree setup command ${status}${tail ? `:\n${tail}` : ""}`);
    }
  }

  /** Bounded diff against the base commit, including untracked files; git failures become diffError. */
  async summarize(id: string): Promise<AgentWorktreeResult | undefined> {
    const lease = this.#leases.get(id);
    if (!lease) return undefined;
    const result: AgentWorktreeResult = {
      path: lease.path,
      branch: lease.branch,
      ...(lease.baseRef ? { baseRef: lease.baseRef } : {}),
      changedFiles: [],
      diffstat: { files: 0, insertions: 0, deletions: 0 },
      kept: fs.existsSync(lease.path),
    };
    if (!result.kept) return result;
    try {
      const options = { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS };
      const [tracked, untracked] = await Promise.all([
        executeFile("git", ["-c", "core.quotepath=off", "diff", "--numstat", "--no-renames", lease.baseRef ?? "HEAD", "--"], options),
        executeFile("git", ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard"], options),
      ]);
      const files = new Set<string>();
      for (const line of tracked.stdout.split("\n")) {
        const match = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
        if (!match) continue;
        files.add(match[3]!);
        if (match[1] !== "-") result.diffstat.insertions += Number(match[1]);
        if (match[2] !== "-") result.diffstat.deletions += Number(match[2]);
      }
      for (const file of untracked.stdout.split("\n")) {
        if (!file || files.has(file)) continue;
        files.add(file);
        if (files.size <= MAX_CHANGED_FILES) result.diffstat.insertions += countLines(path.join(lease.path, file));
      }
      result.diffstat.files = files.size;
      result.changedFiles = [...files].sort().slice(0, MAX_CHANGED_FILES);
    } catch (error) {
      result.diffError = (error instanceof Error ? error.message : String(error)).split("\n", 1)[0]!.slice(0, 500);
    }
    return result;
  }

  /** Inspect diff stat, full unified patch, and untracked files for an active worktree lease. */
  async diff(
    id: string,
    options: { maxChars?: number; files?: readonly string[] } = {},
  ): Promise<AgentWorktreeDiffResult> {
    const lease = this.#leases.get(id);
    if (!lease || !fs.existsSync(lease.path)) {
      throw new Error(`No active worktree found for agent ${id}`);
    }
    const requestedMax = options.maxChars ?? DEFAULT_DIFF_MAX_CHARS;
    if (!Number.isFinite(requestedMax)) {
      throw new Error("Invalid maxChars for worktree diff");
    }
    const maxChars = Math.max(MIN_DIFF_MAX_CHARS, Math.min(MAX_DIFF_MAX_CHARS, Math.trunc(requestedMax)));
    const fileFilters = options.files ? [...options.files] : [];
    for (const file of fileFilters) {
      if (typeof file !== "string" || file.length === 0 || file.includes("\0")) {
        throw new Error("Worktree diff files entries must be non-empty strings");
      }
    }
    const baseRef = lease.baseRef ?? "HEAD";
    const pathArgs = fileFilters.length > 0 ? ["--", ...fileFilters] : ["--"];
    const execOpts = { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS };
    const [statRes, patchRes, namesRes, untrackedRes] = await Promise.all([
      executeFile("git", ["-c", "core.quotepath=off", "diff", "--stat", "--no-renames", baseRef, ...pathArgs], execOpts),
      executeFile("git", ["-c", "core.quotepath=off", "diff", "--no-renames", baseRef, ...pathArgs], execOpts),
      executeFile("git", ["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", baseRef, ...pathArgs], execOpts),
      executeFile("git", ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard", ...pathArgs], execOpts),
    ]);
    const trackedFiles = namesRes.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    const untrackedFiles = untrackedRes.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    const combined = new Set([...trackedFiles, ...untrackedFiles]);
    const truncated = patchRes.stdout.length > maxChars;
    const patch = truncated ? patchRes.stdout.slice(0, maxChars) : patchRes.stdout;
    return {
      path: lease.path,
      branch: lease.branch,
      ...(lease.baseRef ? { baseRef: lease.baseRef } : {}),
      stat: statRes.stdout.trimEnd(),
      patch,
      changedFiles: [...combined].sort().slice(0, MAX_CHANGED_FILES),
      untrackedFiles: [...new Set(untrackedFiles)].sort().slice(0, MAX_CHANGED_FILES),
      truncated,
    };
  }

  /**
   * Stage and commit all changes in a leased worktree on its branch.
   */
  async commitAll(
    id: string,
    options: { message?: string; allowEmpty?: boolean } = {},
  ): Promise<AgentWorktreeCommitResult> {
    const lease = this.#leases.get(id);
    if (!lease || !fs.existsSync(lease.path)) {
      throw new Error(`No active worktree found for agent ${id}`);
    }
    if (lease.backend !== "ovnfs") {
      assertWorktreePathSafe(lease.gitRoot, lease.path);
    }
    const status = await executeFile(
      "git",
      ["status", "--porcelain", "--untracked-files=normal"],
      { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS },
    );
    if (status.stdout.trim() === "" && options.allowEmpty !== true) {
      return { committed: false, changedFiles: [] };
    }
    await executeFile("git", ["add", "-A"], { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS });
    const staged = await executeFile(
      "git",
      ["diff", "--cached", "--name-only"],
      { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS },
    );
    const changedFiles = staged.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (changedFiles.length === 0 && options.allowEmpty !== true) {
      return { committed: false, changedFiles: [] };
    }
    const commitMessage =
      typeof options.message === "string" && options.message.trim()
        ? options.message.trim()
        : `chore(fabric): ${lease.branch}`;
    const identity = await this.#gitIdentityPrefix(lease.path);
    const commitArgs = [...identity, "commit", ...(options.allowEmpty === true ? ["--allow-empty"] : []), "-m", commitMessage];
    await executeFile("git", commitArgs, { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS });
    const sha = (await executeFile("git", ["rev-parse", "HEAD"], { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })).stdout.trim();
    return { committed: true, sha, changedFiles };
  }

  /**
   * Merge a leased worktree branch back into the repository's current HEAD with
   * fail-closed clean-tree checks, verified queue admission, and preflight conflict detection.
   */
  async merge(
    id: string,
    options: {
      strategy?: AgentWorktreeMergeStrategy;
      commitMessage?: string;
      dryRun?: boolean;
      cleanup?: boolean;
      deleteBranch?: boolean;
      autoCommit?: boolean;
      parkOnDirtyParent?: boolean;
      dockerMountProbe?: DockerBindMountProbe;
      verify?: AgentWorktreeMergeVerifyOptions;
      onlyWhenBaseMoved?: boolean;
      autoRebase?: boolean;
    } = {},
  ): Promise<AgentWorktreeMergeResult> {
    const strategy: AgentWorktreeMergeStrategy = options.strategy ?? "merge";
    if (strategy !== "ff-only" && strategy !== "merge" && strategy !== "squash") {
      throw new Error(`Invalid worktree merge strategy: ${String(strategy)}`);
    }
    if (options.verify !== undefined && (!options.verify.command || !options.verify.command.trim())) {
      throw new Error("Post-merge verify command must be a non-empty string");
    }
    const lease = this.#leases.get(id);
    if (!lease || !fs.existsSync(lease.path)) {
      decideDaemonMergeQueue({
        hasLease: false,
        worktreeDirty: false,
        autoCommit: false,
        parentTrackedDirty: false,
        dryRun: options.dryRun === true,
        hasConflicts: false,
        ffOnlyDiverged: false,
      });
      throw new Error(`No active worktree found for agent ${id}`);
    }
    if (lease.backend !== "ovnfs") {
      assertWorktreePathSafe(lease.gitRoot, lease.path);
    }
    const executeMerge = async (): Promise<AgentWorktreeMergeResult> => {
      const currentLease = this.#leases.get(id);
      if (!currentLease || !fs.existsSync(currentLease.path)) {
        decideDaemonMergeQueue({
          hasLease: false,
          worktreeDirty: false,
          autoCommit: false,
          parentTrackedDirty: false,
          dryRun: options.dryRun === true,
          hasConflicts: false,
          ffOnlyDiverged: false,
        });
        throw new Error(`No active worktree found for agent ${id}`);
      }
      const autoCommit = options.autoCommit === true;
      const dryRun = options.dryRun === true;
      const parkOnDirtyParent = options.parkOnDirtyParent === true;
      const commitMessage =
        typeof options.commitMessage === "string" && options.commitMessage.trim()
          ? options.commitMessage.trim()
          : undefined;

      const wtStatus = await executeFile(
        "git",
        ["status", "--porcelain", "--untracked-files=normal"],
        { cwd: currentLease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS },
      );
      const initialWtDirty = wtStatus.stdout.trim() !== "";
      if (initialWtDirty && (!autoCommit || dryRun)) {
        decideDaemonMergeQueue({
          hasLease: true,
          worktreeDirty: true,
          autoCommit: false,
          parentTrackedDirty: false,
          dryRun,
          hasConflicts: false,
          ffOnlyDiverged: false,
        });
        throw new Error(
          dryRun
            ? "Cannot dry-run merge while worktree has uncommitted changes; commit them in the worktree first"
            : "Worktree has uncommitted changes; commit them in the worktree before merging",
        );
      }

      let committed = false;
      let commitSha: string | undefined;
      if (initialWtDirty && autoCommit && !dryRun) {
        const res = await this.commitAll(id, {
          message: commitMessage ?? `chore(fabric): ${lease.branch}`,
        });
        committed = res.committed;
        commitSha = res.sha;
      }

      const rootStatus = dryRun
        ? { stdout: "" }
        : await executeFile("git", ["status", "--porcelain", "--untracked-files=no"], {
            cwd: lease.gitRoot,
            timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
          });
      const parentTrackedDirty = !dryRun && rootStatus.stdout.trim() !== "";

      if (lease.backend === "ovnfs") {
        await preserveOvnfsBranch(lease.gitRoot, lease.path, lease.branch, lease.baseRef);
      }
      await executeFile(
        "git",
        ["rev-parse", "--verify", `refs/heads/${lease.branch}`],
        { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS },
      );
      const targetBranch = await executeFile(
        "git",
        ["symbolic-ref", "--quiet", "--short", "HEAD"],
        { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS },
      ).then(
        (r) => r.stdout.trim() || "HEAD",
        () => "HEAD",
      );
      const targetHeadBefore = (
        await executeFile("git", ["rev-parse", "HEAD"], {
          cwd: lease.gitRoot,
          timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
        })
      ).stdout.trim();

      const targetIsAncestor = async (): Promise<boolean> => {
        try {
          await executeFile(
            "git",
            ["merge-base", "--is-ancestor", targetHeadBefore, lease.branch],
            { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS },
          );
          return true;
        } catch (error) {
          const err = error as { code?: unknown };
          if (err.code !== 1) throw error;
          return false;
        }
      };

      let rebased = false;
      const autoRebase = options.autoRebase === true;
      // The verified kernel owns every auto-rebase decision. Git facts are probed lazily so
      // ineligible merges never pay for `merge-base`/`symbolic-ref` calls.
      const rebaseEligible = !dryRun && autoRebase && !parentTrackedDirty;
      const ancestor = rebaseEligible ? await targetIsAncestor() : false;
      const rebaseCandidate = decideDaemonMergeAutoRebase({
        dryRun,
        autoRebase,
        parentTrackedDirty,
        targetIsAncestor: ancestor,
        onOwnBranch: true,
      });
      if (rebaseCandidate.attemptsRebase) {
        // Only rebase when the worktree is on its own branch; a detached or foreign HEAD would
        // rewrite commits the branch (and the stored baseRef) know nothing about.
        const checkedOutBranch = await executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
          cwd: currentLease.path,
          timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
        }).then(
          (r) => r.stdout.trim(),
          () => "",
        );
        const onOwnBranch = checkedOutBranch === lease.branch;
        const rebasePlan = decideDaemonMergeAutoRebase({
          dryRun,
          autoRebase,
          parentTrackedDirty,
          targetIsAncestor: ancestor,
          onOwnBranch,
        });
        if (rebasePlan.attemptsRebase) {
          let rebaseSucceeded = false;
          try {
            if (lease.backend === "ovnfs") {
              // An ovnfs checkout has its own object store: bring the target tip over by ref name
              // (always advertised) before rebasing onto it. A failed fetch parks like a failed rebase.
              await fetchCommitFromGitRoot(currentLease.path, lease.gitRoot, targetHeadBefore, [
                ...(targetBranch !== "HEAD" ? [`refs/heads/${targetBranch}`] : []),
                "HEAD",
                targetHeadBefore,
              ]);
            }
            const rebaseIdentity = await this.#gitIdentityPrefix(currentLease.path);
            await executeFile("git", [...rebaseIdentity, "rebase", targetHeadBefore], {
              cwd: currentLease.path,
              timeoutMs: REBASE_TIMEOUT_MS,
            });
            if (lease.backend === "ovnfs") {
              await preserveOvnfsBranch(lease.gitRoot, lease.path, lease.branch, lease.baseRef, { force: true });
            }
            rebaseSucceeded = true;
          } catch {
            // Never leave the worktree mid-rebase; fall through to normal parking.
            await executeFile("git", ["rebase", "--abort"], {
              cwd: currentLease.path,
              timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
            }).catch(() => undefined);
            const gitDir = path.resolve(
              currentLease.path,
              (
                await executeFile("git", ["rev-parse", "--git-dir"], {
                  cwd: currentLease.path,
                  timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
                })
              ).stdout.trim(),
            );
            const abortLeftMidRebase =
              fs.existsSync(path.join(gitDir, "rebase-merge")) || fs.existsSync(path.join(gitDir, "rebase-apply"));
            const failed = decideDaemonMergeAutoRebase({
              dryRun,
              autoRebase,
              parentTrackedDirty,
              targetIsAncestor: ancestor,
              onOwnBranch,
              rebaseSucceeded: false,
              abortLeftMidRebase,
            });
            if (failed.action === "AbortFailedError") {
              throw new Error(
                `Auto-rebase failed and the worktree at ${currentLease.path} is still mid-rebase; resolve it manually (git rebase --abort)`,
              );
            }
          }
          if (rebaseSucceeded) {
            rebased =
              decideDaemonMergeAutoRebase({
                dryRun,
                autoRebase,
                parentTrackedDirty,
                targetIsAncestor: ancestor,
                onOwnBranch,
                rebaseSucceeded: true,
              }).action === "RebaseSucceeded";
          }
        }
      }
      const rebaseInfo = rebased ? { rebased: true as const, rebasedOnto: targetHeadBefore } : {};

      let ffOnlyDiverged = false;
      if (strategy === "ff-only") {
        ffOnlyDiverged = !(await targetIsAncestor());
      }

      let conflictList: string[] | undefined;
      if (!ffOnlyDiverged) {
        try {
          await executeFile(
            "git",
            ["merge-tree", "--write-tree", targetHeadBefore, lease.branch],
            { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS },
          );
        } catch (error) {
          const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
          if (err.code === 1) {
            const parsed = parseMergeTreeConflicts(`${String(err.stdout ?? "")}\n${String(err.stderr ?? "")}`);
            conflictList = parsed.length > 0 ? parsed : ["Merge conflict detected"];
          } else if (isUnknownOptionError(error) && !dryRun) {
            // Older Git without `--write-tree`: live merge below still reports conflicts.
          } else {
            throw error;
          }
        }
      }

      let requiresPostMergeVerify = false;
      let postMergeVerifyPassed = false;
      let postMergeVerifyAttempt: CodingPipelineVerifyAttempt | undefined;

      const skipBaseUnchanged =
        options.onlyWhenBaseMoved === true &&
        Boolean(lease.baseRef) &&
        targetHeadBefore === lease.baseRef;
      if (rebased) {
        // The base now equals the rebase target; keep the original value until the
        // onlyWhenBaseMoved check above so post-merge verify still runs on a rebased tree.
        lease.baseRef = targetHeadBefore;
        currentLease.baseRef = targetHeadBefore;
      }

      if (!ffOnlyDiverged && !conflictList && options.verify && !skipBaseUnchanged) {
        requiresPostMergeVerify = true;
        const trialDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-merge-gate-")));
        try {
          await executeFile("git", ["worktree", "add", "--detach", trialDir, targetHeadBefore], {
            cwd: lease.gitRoot,
            timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
          });
          const trialIdentity = await this.#gitIdentityPrefix(lease.gitRoot);
          await this.#runGitMerge(trialDir, trialIdentity, strategy, lease.branch, commitMessage);
          const verifyOpts = options.verify;
          postMergeVerifyAttempt = await executeVerifyProcess({
            cwd: trialDir,
            command: verifyOpts.command,
            round: 1,
            ...(verifyOpts.timeoutMs !== undefined ? { timeoutMs: verifyOpts.timeoutMs } : {}),
            ...(verifyOpts.maxOutputChars !== undefined ? { maxOutputChars: verifyOpts.maxOutputChars } : {}),
            ...(verifyOpts.signal ? { signal: verifyOpts.signal } : {}),
            ...(verifyOpts.sandbox !== undefined ? { sandbox: verifyOpts.sandbox } : {}),
            ...(verifyOpts.allowNetwork !== undefined ? { allowNetwork: verifyOpts.allowNetwork } : {}),
            ...(verifyOpts.envAllowlist ? { envAllowlist: verifyOpts.envAllowlist } : {}),
          });
          postMergeVerifyPassed = postMergeVerifyAttempt.passed;
        } finally {
          try {
            await executeFile("git", ["worktree", "remove", "--force", trialDir], {
              cwd: lease.gitRoot,
              timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
            });
          } catch {
            await executeFile("git", ["worktree", "prune"], {
              cwd: lease.gitRoot,
              timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
            }).catch(() => undefined);
          }
          try {
            fs.rmSync(trialDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
          } catch {
            // Best-effort cleanup of temp directory.
          }
        }
      }

      const worktreeDirtyRemaining = dryRun ? initialWtDirty : false;
      const decision = decideDaemonMergeQueue({
        hasLease: true,
        worktreeDirty: worktreeDirtyRemaining,
        autoCommit,
        parentTrackedDirty,
        dryRun,
        hasConflicts: Boolean(conflictList),
        ffOnlyDiverged,
        requiresPostMergeVerify,
        postMergeVerifyPassed,
      });

      const capturePatch = async (): Promise<string | undefined> => {
        try {
          const d = await this.diff(id, { maxChars: DEFAULT_DIFF_MAX_CHARS });
          return d.patch || undefined;
        } catch {
          return undefined;
        }
      };

      if (decision.action === "ParkDiverged") {
        const patch = await capturePatch();
        return {
          merged: false,
          parked: true,
          parkReason: "diverged",
          strategy,
          branch: lease.branch,
          targetBranch,
          conflicts: ["Target branch has diverged; fast-forward is not possible"],
          ...rebaseInfo,
          ...(patch ? { patch } : {}),
          ...(committed ? { committed: true as const, ...(commitSha ? { commitSha } : {}) } : {}),
          ...(dryRun ? { dryRun: true } : {}),
        };
      }
      if (decision.action === "ParkConflicts") {
        const patch = await capturePatch();
        return {
          merged: false,
          parked: true,
          parkReason: "conflicts",
          strategy,
          branch: lease.branch,
          targetBranch,
          conflicts: conflictList ?? ["Merge conflict detected"],
          ...rebaseInfo,
          ...(patch ? { patch } : {}),
          ...(committed ? { committed: true as const, ...(commitSha ? { commitSha } : {}) } : {}),
          ...(dryRun ? { dryRun: true } : {}),
        };
      }
      if (decision.action === "ParkPostMergeVerifyFailed") {
        const patch = await capturePatch();
        return {
          merged: false,
          parked: true,
          parkReason: "post_merge_verify_failed",
          strategy,
          branch: lease.branch,
          targetBranch,
          conflicts: [
            `Post-merge verification failed (exit ${postMergeVerifyAttempt?.exitCode ?? 1}): ${options.verify?.command ?? ""}`,
          ],
          ...(postMergeVerifyAttempt ? { postMergeVerify: postMergeVerifyAttempt } : {}),
          ...rebaseInfo,
          ...(patch ? { patch } : {}),
          ...(committed ? { committed: true as const, ...(commitSha ? { commitSha } : {}) } : {}),
          ...(dryRun ? { dryRun: true } : {}),
        };
      }
      if (decision.action === "ParkParentDirty") {
        if (!parkOnDirtyParent) {
          throw new Error("Target repository has uncommitted changes; commit or stash them before merging");
        }
        const patch = await capturePatch();
        return {
          merged: false,
          parked: true,
          parkReason: "dirty_parent",
          strategy,
          branch: lease.branch,
          targetBranch,
          conflicts: ["Target repository has uncommitted tracked changes; worktree parked with patch"],
          ...(patch ? { patch } : {}),
          ...(committed ? { committed: true as const, ...(commitSha ? { commitSha } : {}) } : {}),
        };
      }
      if (decision.action === "DryRunOk") {
        return {
          merged: true,
          strategy,
          branch: lease.branch,
          targetBranch,
          gitRoot: lease.gitRoot,
          dryRun: true,
          ...(postMergeVerifyAttempt ? { postMergeVerify: postMergeVerifyAttempt } : {}),
        };
      }

      if ((postMergeVerifyAttempt || options.verify) && !dryRun) {
        const currentHead = (
          await executeFile("git", ["rev-parse", "HEAD"], {
            cwd: lease.gitRoot,
            timeoutMs: GIT_SUMMARY_TIMEOUT_MS,
          })
        ).stdout.trim();
        if (currentHead !== targetHeadBefore) {
          const patch = await capturePatch();
          return {
            merged: false,
            parked: true,
            parkReason: "post_merge_verify_failed",
            strategy,
            branch: lease.branch,
            targetBranch,
            conflicts: ["Target HEAD moved during post-merge verification; retry merge against latest HEAD"],
            ...(postMergeVerifyAttempt ? { postMergeVerify: postMergeVerifyAttempt } : {}),
            ...rebaseInfo,
            ...(patch ? { patch } : {}),
            ...(committed ? { committed: true as const, ...(commitSha ? { commitSha } : {}) } : {}),
          };
        }
      }

      const identity = await this.#gitIdentityPrefix(lease.gitRoot);
      await this.#runGitMerge(lease.gitRoot, identity, strategy, lease.branch, commitMessage);

      const targetHead = (
        await executeFile("git", ["rev-parse", "HEAD"], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })
      ).stdout.trim();
      let cleanedUp = false;
      if (options.cleanup === true) {
        cleanedUp = await this.cleanup(id, options.deleteBranch ?? true, {
          ...(options.dockerMountProbe ? { dockerMountProbe: options.dockerMountProbe } : {}),
        });
      }
      return {
        merged: true,
        strategy,
        branch: lease.branch,
        targetBranch,
        gitRoot: lease.gitRoot,
        targetHead,
        ...(cleanedUp ? { cleanedUp: true } : {}),
        ...(committed ? { committed: true as const, ...(commitSha ? { commitSha } : {}) } : {}),
        ...(postMergeVerifyAttempt ? { postMergeVerify: postMergeVerifyAttempt } : {}),
        ...rebaseInfo,
      };
    };

    return options.dryRun === true ? executeMerge() : this.#enqueueMerge(lease.gitRoot, executeMerge);
  }

  /**
   * True only when the leased worktree still exists, has no tracked or untracked
   * changes, has no commits ahead of baseRef, and still owns its created branch.
   * Fails closed on missing baseRef or any Git error.
   */
  async isClean(id: string, summary?: AgentWorktreeResult): Promise<boolean> {
    const lease = this.#leases.get(id);
    if (!lease || !lease.baseRef || !fs.existsSync(lease.path) || !fs.existsSync(path.join(lease.path, ".git"))) {
      return false;
    }
    if (summary && (summary.diffError || summary.diffstat.files > 0 || summary.changedFiles.length > 0)) {
      return false;
    }
    try {
      const options = { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS };
      const [head, branch, status] = await Promise.all([
        executeFile("git", ["rev-parse", "HEAD"], options),
        executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], options),
        executeFile("git", ["status", "--porcelain", "--untracked-files=normal"], options),
      ]);
      return (
        head.stdout.trim() === lease.baseRef &&
        branch.stdout.trim() === lease.branch &&
        status.stdout.trim() === ""
      );
    } catch {
      return false;
    }
  }

  /**
   * Auto-cleanup helper that serializes against explicit cleanup(), checks
   * cleanliness before probing Docker (fast path for dirty worktrees), and
   * re-checks cleanliness immediately after the Docker probe to close TOCTOU.
   */
  async cleanupIfClean(
    id: string,
    summary?: AgentWorktreeResult,
    options: { dockerMountProbe?: DockerBindMountProbe } = {},
  ): Promise<boolean> {
    if (this.#cleaning.has(id) || !this.#leases.has(id)) return false;
    const task = (async (): Promise<boolean> => {
      const lease = this.#leases.get(id);
      if (!lease) return false;
      if (!(await this.isClean(id, summary))) return false;
      const probe = options.dockerMountProbe ?? this.#dockerMountProbe;
      if (lease.backend === "ovnfs" && lease.ovnfsName) {
        await assertWorktreeNotDockerMounted(lease.path, probe);
        if (!(await this.isClean(id))) return false;
        await removeOvnfsWorktree(lease.ovnfsName, { force: true });
        const existing = await executeFile("git", ["branch", "--list", lease.branch], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })
          .then((r) => r.stdout.trim(), () => "");
        if (existing) {
          await executeFile("git", ["branch", "-D", lease.branch], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS });
        }
        if (this.#leases.get(id) === lease) this.#leases.delete(id);
        return true;
      }
      assertWorktreePathSafe(lease.gitRoot, lease.path);
      await assertWorktreeNotDockerMounted(lease.path, probe);
      if (!(await this.isClean(id))) return false;
      await removeWorktree(lease.gitRoot, lease.path, lease.branch, { skipMountCheck: true });
      if (this.#leases.get(id) === lease) this.#leases.delete(id);
      return true;
    })();
    this.#cleaning.set(id, task);
    try {
      return await task;
    } finally {
      if (this.#cleaning.get(id) === task) this.#cleaning.delete(id);
    }
  }

  async cleanup(
    id: string,
    deleteBranch = false,
    options: { dockerMountProbe?: DockerBindMountProbe } = {},
  ): Promise<boolean> {
    const inflight = this.#cleaning.get(id);
    if (inflight) {
      await inflight.catch(() => undefined);
    }
    const lease = this.#leases.get(id);
    if (!lease) return false;
    const task = (async (): Promise<boolean> => {
      const probe = options.dockerMountProbe ?? this.#dockerMountProbe;
      if (lease.backend === "ovnfs" && lease.ovnfsName) {
        await assertWorktreeNotDockerMounted(lease.path, probe);
        if (deleteBranch && fs.existsSync(path.join(lease.path, ".git"))) {
          const actualBranch = (await executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })).stdout.trim();
          if (actualBranch !== lease.branch) throw new Error("Refusing cleanup: worktree branch ownership changed");
        }
        if (!deleteBranch) {
          await preserveOvnfsBranch(lease.gitRoot, lease.path, lease.branch, lease.baseRef);
        }
        await removeOvnfsWorktree(lease.ovnfsName, { force: true });
        if (deleteBranch) {
          const existing = await executeFile("git", ["branch", "--list", lease.branch], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })
            .then((r) => r.stdout.trim(), () => "");
          if (existing) {
            await executeFile("git", ["branch", "-D", lease.branch], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS });
          }
        }
        if (this.#leases.get(id) === lease) this.#leases.delete(id);
        return true;
      }
      assertWorktreePathSafe(lease.gitRoot, lease.path);
      await assertWorktreeNotDockerMounted(lease.path, probe);
      if (deleteBranch && fs.existsSync(path.join(lease.path, ".git"))) {
        const actualBranch = (await executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })).stdout.trim();
        if (actualBranch !== lease.branch) throw new Error("Refusing cleanup: worktree branch ownership changed");
      }
      await removeWorktree(lease.gitRoot, lease.path, deleteBranch ? lease.branch : undefined, { skipMountCheck: true });
      if (this.#leases.get(id) === lease) this.#leases.delete(id);
      return true;
    })();
    this.#cleaning.set(id, task);
    try {
      return await task;
    } finally {
      if (this.#cleaning.get(id) === task) this.#cleaning.delete(id);
    }
  }
}
