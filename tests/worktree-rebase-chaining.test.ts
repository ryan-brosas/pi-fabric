import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneStaleMergeTrialWorktrees, WorktreeManager } from "../src/agents/worktree-manager.js";
import { resolveUpstreamWorktreeStartPoint, type DaemonDagUpstreamEntry } from "../src/daemon/dag-handoff.js";
import type { DaemonFactoryJob } from "../src/daemon/protocol.js";

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const tmp = (prefix: string): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
};

const configure = (cwd: string) => {
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.invalid");
};

const createRepo = () => {
  const root = tmp("fabric-wt-rebase-");
  git(root, "init", "-q");
  configure(root);
  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  return root;
};

const commitFile = (cwd: string, file: string, content: string, message = `edit ${file}`) => {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", message);
};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("worktree startPoint chaining", () => {
  it("starts a new worktree from an upstream branch or sha and rejects bad refs", async () => {
    const root = createRepo();
    const manager = new WorktreeManager();
    const up = await manager.create("up00000011112222", root, "upstream");
    configure(up.path);
    commitFile(up.path, "up.txt", "from upstream\n");
    const upHead = git(up.path, "rev-parse", "HEAD");

    const byBranch = await manager.create("dn00000011112222", root, "down", false, {
      startPoint: `refs/heads/${up.branch}`,
    });
    expect(byBranch.baseRef).toBe(upHead);
    expect(fs.readFileSync(path.join(byBranch.path, "up.txt"), "utf8")).toBe("from upstream\n");

    const bySha = await manager.create("sh00000011112222", root, "sha", false, { startPoint: upHead });
    expect(bySha.baseRef).toBe(upHead);

    const plain = await manager.create("pl00000011112222", root, "plain", false, { startPoint: "HEAD" });
    expect(plain.baseRef).toBe(git(root, "rev-parse", "HEAD"));
    expect(fs.existsSync(path.join(plain.path, "up.txt"))).toBe(false);

    await expect(
      manager.create("bd00000011112222", root, "bad", false, { startPoint: "refs/heads/does-not-exist" }),
    ).rejects.toThrow(/startPoint/);
    await expect(
      manager.create("bd10000011112222", root, "bad", false, { startPoint: "--output=x" }),
    ).rejects.toThrow(/Invalid worktree startPoint/);
  });
});

describe("merge autoRebase", () => {
  const setupMovedBase = async (manager: WorktreeManager, id: string, conflicting = false) => {
    const root = createRepo();
    const lease = await manager.create(id, root, "rebase-worker");
    configure(lease.path);
    if (conflicting) commitFile(lease.path, "a.txt", "one\nworker\n");
    else commitFile(lease.path, "w.txt", "worker\n");
    if (conflicting) commitFile(root, "a.txt", "one\ntarget\n");
    else commitFile(root, "r.txt", "root\n");
    return { root, lease };
  };

  it("parks diverged ff-only merges when autoRebase is off", async () => {
    const manager = new WorktreeManager();
    const id = "off0000011112222";
    const { lease } = await setupMovedBase(manager, id);
    const result = await manager.merge(id, { strategy: "ff-only" });
    expect(result).toMatchObject({ merged: false, parked: true, parkReason: "diverged" });
    expect(result.rebased).toBeUndefined();
    expect(git(lease.path, "status", "--porcelain")).toBe("");
  });

  it("rebases and fast-forwards, still verifying under onlyWhenBaseMoved", async () => {
    const manager = new WorktreeManager();
    const id = "ok00000011112222";
    const { root, lease } = await setupMovedBase(manager, id);
    const originalBase = lease.baseRef;
    const targetBefore = git(root, "rev-parse", "HEAD");
    const result = await manager.merge(id, {
      strategy: "ff-only",
      autoRebase: true,
      onlyWhenBaseMoved: true,
      verify: { command: 'node -e "const f=require(\'fs\');process.exit(f.existsSync(\'r.txt\')&&f.existsSync(\'w.txt\')?0:1)"' },
    });
    expect(result.merged).toBe(true);
    expect(result.rebased).toBe(true);
    expect(result.rebasedOnto).toBe(targetBefore);
    expect(result.postMergeVerify).toMatchObject({ passed: true, exitCode: 0 });
    expect(fs.existsSync(path.join(root, "r.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "w.txt"))).toBe(true);
    expect(git(root, "rev-parse", "HEAD")).toBe(result.targetHead);
    expect(git(root, "rev-parse", "HEAD~1")).toBe(targetBefore);
    expect(manager.get(id)?.baseRef).toBe(targetBefore);
    expect(manager.get(id)?.baseRef).not.toBe(originalBase);
    expect(fs.existsSync(path.join(git(lease.path, "rev-parse", "--git-dir"), "rebase-merge"))).toBe(false);
  });

  it("does not touch the base when the branch already contains the target head", async () => {
    const manager = new WorktreeManager();
    const id = "no00000011112222";
    const root = createRepo();
    const lease = await manager.create(id, root, "plain-worker");
    configure(lease.path);
    commitFile(lease.path, "w.txt", "worker\n");
    const result = await manager.merge(id, { strategy: "ff-only", autoRebase: true });
    expect(result.merged).toBe(true);
    expect(result.rebased).toBeUndefined();
  });

  it("aborts a conflicting rebase, leaves no rebase state, and parks", async () => {
    const manager = new WorktreeManager();
    const id = "cf00000011112222";
    const { root, lease } = await setupMovedBase(manager, id, true);
    const branchBefore = git(lease.path, "rev-parse", "HEAD");
    const rootBefore = git(root, "rev-parse", "HEAD");
    const result = await manager.merge(id, { strategy: "merge", autoRebase: true });
    expect(result.merged).toBe(false);
    expect(result.parked).toBe(true);
    expect(result.parkReason).toBe("conflicts");
    expect(result.rebased).toBeUndefined();
    const gitDir = path.resolve(lease.path, git(lease.path, "rev-parse", "--git-dir"));
    expect(fs.existsSync(path.join(gitDir, "rebase-merge"))).toBe(false);
    expect(fs.existsSync(path.join(gitDir, "rebase-apply"))).toBe(false);
    expect(git(lease.path, "status", "--porcelain")).toBe("");
    expect(git(lease.path, "rev-parse", "HEAD")).toBe(branchBefore);
    expect(git(root, "rev-parse", "HEAD")).toBe(rootBefore);

    const ff = await manager.merge(id, { strategy: "ff-only", autoRebase: true });
    expect(ff).toMatchObject({ merged: false, parked: true, parkReason: "diverged" });
    expect(fs.existsSync(path.join(gitDir, "rebase-merge"))).toBe(false);
  });

  it("skips auto-rebase on a detached HEAD and leaves baseRef untouched", async () => {
    const manager = new WorktreeManager();
    const id = "dh00000011112222";
    const { root, lease } = await setupMovedBase(manager, id);
    const originalBase = lease.baseRef;
    const branchBefore = git(lease.path, "rev-parse", "HEAD");
    const rootBefore = git(root, "rev-parse", "HEAD");
    git(lease.path, "checkout", "-q", "--detach");
    const result = await manager.merge(id, { strategy: "ff-only", autoRebase: true });
    expect(result.rebased).toBeUndefined();
    expect(result.merged).toBe(false);
    expect(result).toMatchObject({ parked: true, parkReason: "diverged" });
    expect(git(lease.path, "rev-parse", "HEAD")).toBe(branchBefore);
    expect(git(root, "rev-parse", "HEAD")).toBe(rootBefore);
    expect(manager.get(id)?.baseRef).toBe(originalBase);
    const gitDir = path.resolve(lease.path, git(lease.path, "rev-parse", "--git-dir"));
    expect(fs.existsSync(path.join(gitDir, "rebase-merge"))).toBe(false);
    expect(fs.existsSync(path.join(gitDir, "rebase-apply"))).toBe(false);
  });

  it("skips auto-rebase when the parent checkout has tracked changes", async () => {
    const manager = new WorktreeManager();
    const id = "pd00000011112222";
    const { root, lease } = await setupMovedBase(manager, id);
    const branchBefore = git(lease.path, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\ndirty\n");
    const result = await manager.merge(id, { strategy: "ff-only", autoRebase: true });
    expect(result.merged).toBe(false);
    expect(result.rebased).toBeUndefined();
    expect(git(lease.path, "rev-parse", "HEAD")).toBe(branchBefore);
    const gitDir = path.resolve(lease.path, git(lease.path, "rev-parse", "--git-dir"));
    expect(fs.existsSync(path.join(gitDir, "rebase-merge"))).toBe(false);
  });

  it("dryRun never rebases", async () => {
    const manager = new WorktreeManager();
    const id = "dr00000011112222";
    const { root, lease } = await setupMovedBase(manager, id);
    const branchBefore = git(lease.path, "rev-parse", "HEAD");
    const rootBefore = git(root, "rev-parse", "HEAD");
    const result = await manager.merge(id, { strategy: "ff-only", autoRebase: true, dryRun: true });
    expect(result).toMatchObject({ parked: true, parkReason: "diverged", dryRun: true });
    expect(result.rebased).toBeUndefined();
    expect(git(lease.path, "rev-parse", "HEAD")).toBe(branchBefore);
    expect(git(root, "rev-parse", "HEAD")).toBe(rootBefore);
  });
});

describe("pruneStaleMergeTrialWorktrees", () => {
  it("removes only old pf-merge-gate dirs and prunes dangling registrations", async () => {
    const root = createRepo();
    const tmpDir = tmp("fabric-prune-tmp-");
    const stale = path.join(tmpDir, "pf-merge-gate-stale");
    const fresh = path.join(tmpDir, "pf-merge-gate-fresh");
    const other = path.join(tmpDir, "unrelated-old");
    git(root, "worktree", "add", "--detach", stale, "HEAD");
    for (const dir of [fresh, other]) fs.mkdirSync(dir);
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(other, old, old);

    const result = await pruneStaleMergeTrialWorktrees([root, root, path.join(root, "missing")], {
      tmpDir,
      maxAgeMs: 10 * 60_000,
    });
    expect(result).toEqual({ removedDirs: 1, prunedRepos: 1 });
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
    expect(git(root, "worktree", "list", "--porcelain")).not.toContain("pf-merge-gate-stale");
  });

  it("never throws on missing dirs", async () => {
    await expect(
      pruneStaleMergeTrialWorktrees(["/nonexistent-root"], { tmpDir: "/nonexistent-tmp" }),
    ).resolves.toEqual({ removedDirs: 0, prunedRepos: 0 });
  });
});

describe("resolveUpstreamWorktreeStartPoint", () => {
  const makeJob = (overrides: Partial<DaemonFactoryJob> = {}): DaemonFactoryJob => ({
    id: "child",
    pool: "default",
    kind: "agent",
    payload: { prompt: "go" },
    status: "Queued",
    priority: 0,
    attempts: 0,
    maxAttempts: 1,
    nextRunAt: 1,
    createdAt: 1,
    updatedAt: 1,
    cwd: "/repo",
    dependsOn: ["up-a"],
    ...overrides,
  });
  const upstream = (
    jobId: string,
    result: Record<string, unknown> | undefined,
    gitRoot?: string,
  ): DaemonDagUpstreamEntry => ({
    jobId,
    job: makeJob({ id: jobId, status: "Completed", payload: {}, ...(result ? { result } : {}) }),
    ...(gitRoot
      ? { fallbackWorktree: { gitRoot, path: "/p", cwd: "/p", branch: "fabric/fallback" } }
      : {}),
  });
  const unmerged = { worktree: { branch: "fabric/up-a", path: "/p" } };
  const merged = {
    worktree: { branch: "fabric/up-a", path: "/p" },
    pipeline: { merge: { merged: true, targetHead: "t".repeat(40), commitSha: "c".repeat(40) } },
  };
  const target = "/repo";

  it("prefers explicit baseRef and honors chainWorktree:false", () => {
    const ups = [upstream("up-a", unmerged)];
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ payload: { baseRef: "release" } }),
        upstreams: ups,
        targetGitRoot: target,
      }),
    ).toBe("release");
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ payload: { chainWorktree: false } }),
        upstreams: ups,
        targetGitRoot: target,
      }),
    ).toBeUndefined();
  });

  it("chains a single upstream: unmerged branch ref or merged target head", () => {
    expect(
      resolveUpstreamWorktreeStartPoint({ job: makeJob(), upstreams: [upstream("up-a", unmerged)], targetGitRoot: target }),
    ).toBe("refs/heads/fabric/up-a");
    expect(
      resolveUpstreamWorktreeStartPoint({ job: makeJob(), upstreams: [upstream("up-a", merged)], targetGitRoot: target }),
    ).toBe("t".repeat(40));
    const commitOnly = {
      worktree: { branch: "fabric/up-a" },
      pipeline: { merge: { merged: true, commitSha: "c".repeat(40) } },
    };
    expect(
      resolveUpstreamWorktreeStartPoint({ job: makeJob(), upstreams: [upstream("up-a", commitOnly)], targetGitRoot: target }),
    ).toBe("c".repeat(40));
  });

  it("needs baseJobId with multiple upstreams and ignores other repositories", () => {
    const ups = [
      upstream("up-a", unmerged),
      upstream("up-b", { worktree: { branch: "fabric/up-b" } }),
    ];
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ dependsOn: ["up-a", "up-b"] }),
        upstreams: ups,
        targetGitRoot: target,
      }),
    ).toBeUndefined();
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ dependsOn: ["up-a", "up-b"], payload: { baseJobId: "up-b" } }),
        upstreams: ups,
        targetGitRoot: target,
      }),
    ).toBe("refs/heads/fabric/up-b");
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ payload: { baseJobId: "missing" } }),
        upstreams: ups,
        targetGitRoot: target,
      }),
    ).toBeUndefined();
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob(),
        upstreams: [upstream("up-a", undefined, "/other-repo")],
        targetGitRoot: target,
      }),
    ).toBeUndefined();
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob(),
        upstreams: [upstream("up-a", undefined, target)],
        targetGitRoot: target,
      }),
    ).toBe("refs/heads/fabric/fallback");
  });

  it("chains cleaned-up merged upstreams via merge.gitRoot while failing closed across repos or without provenance", () => {
    const cleanedMerge = {
      pipeline: {
        merge: {
          merged: true,
          gitRoot: target,
          targetHead: "m".repeat(40),
          cleanedUp: true,
        },
      },
    };
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ dependsOn: ["up-a"] }),
        upstreams: [upstream("up-a", cleanedMerge)],
        targetGitRoot: target,
      }),
    ).toBe("m".repeat(40));
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ dependsOn: ["up-a"], payload: { baseJobId: "up-a" } }),
        upstreams: [upstream("up-a", cleanedMerge)],
        targetGitRoot: target,
      }),
    ).toBe("m".repeat(40));

    const otherRepoMerge = {
      pipeline: {
        merge: {
          merged: true,
          gitRoot: "/other-repo",
          targetHead: "o".repeat(40),
          cleanedUp: true,
        },
      },
    };
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ dependsOn: ["up-a"] }),
        upstreams: [upstream("up-a", otherRepoMerge)],
        targetGitRoot: target,
      }),
    ).toBeUndefined();

    const noGitRootMerge = {
      pipeline: {
        merge: {
          merged: true,
          targetHead: "n".repeat(40),
          cleanedUp: true,
        },
      },
    };
    expect(
      resolveUpstreamWorktreeStartPoint({
        job: makeJob({ dependsOn: ["up-a"] }),
        upstreams: [upstream("up-a", noGitRootMerge)],
        targetGitRoot: target,
      }),
    ).toBeUndefined();
  });
});
