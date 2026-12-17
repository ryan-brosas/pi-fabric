import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  available: true,
  fusermountAvailable: true,
  mountRoot: "",
  checkouts: new Map<string, string>(),
  calls: [] as Array<{ command: string; args: string[] }>,
  failOvnfsRm: false,
  failGitCheckout: false,
  failGitFetchFromRoot: undefined as string | undefined,
  afterFork: undefined as ((dest: string) => void) | undefined,
}));

vi.mock("../src/agents/transports/process-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agents/transports/process-utils.js")>();
  return {
    ...actual,
    executeFile: async (command: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) => {
      state.calls.push({ command, args: [...args] });
      if (command === "ovnfs") {
        if (!state.available) {
          throw Object.assign(new Error("spawn ovnfs ENOENT"), { code: "ENOENT" });
        }
        const sub = args[0];
        if (sub === "version") {
          return { stdout: "ovnfs v0.11.0\n", stderr: "", exitCode: 0 };
        }
        if (sub === "new") {
          const srcDir = args[1]!;
          const nameIdx = args.indexOf("--name");
          const coName = nameIdx >= 0 ? args[nameIdx + 1]! : "default";
          const dest = path.join(state.mountRoot, coName);
          fs.cpSync(srcDir, dest, { recursive: true });
          execFileSync("git", ["config", "ovnfs.checkout", coName], { cwd: dest });
          state.checkouts.set(coName, dest);
          return { stdout: `${dest}\n`, stderr: "", exitCode: 0 };
        }
        if (sub === "fork") {
          const parentName = args[1]!;
          const nameIdx = args.indexOf("--name");
          const coName = nameIdx >= 0 ? args[nameIdx + 1]! : `${parentName}-1`;
          const parentDir = state.checkouts.get(parentName);
          if (!parentDir) throw Object.assign(new Error(`checkout ${parentName} not found`), { stderr: "not found" });
          const dest = path.join(state.mountRoot, coName);
          fs.cpSync(parentDir, dest, { recursive: true });
          execFileSync("git", ["config", "ovnfs.checkout", coName], { cwd: dest });
          state.checkouts.set(coName, dest);
          state.afterFork?.(dest);
          return { stdout: `${dest}\n`, stderr: "", exitCode: 0 };
        }
        if (sub === "rm") {
          if (state.failOvnfsRm) {
            throw Object.assign(new Error("stubbed ovnfs rm failure"), { stderr: "busy" });
          }
          const coName = args[args.length - 1]!;
          const dest = state.checkouts.get(coName);
          if (!dest) {
            throw Object.assign(new Error(`checkout ${coName} not found`), { stderr: "not found" });
          }
          fs.rmSync(dest, { recursive: true, force: true });
          state.checkouts.delete(coName);
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected ovnfs subcommand in mock: ${sub}`);
      }
      if (command === "fusermount3") {
        if (!state.fusermountAvailable) {
          throw Object.assign(new Error("spawn fusermount3 ENOENT"), { code: "ENOENT" });
        }
        return { stdout: "fusermount3 version: 3.17.2\n", stderr: "", exitCode: 0 };
      }
      if (command === "git" && state.failGitCheckout && args[0] === "checkout") {
        throw Object.assign(new Error("stubbed git checkout failure"), { stderr: "checkout failed" });
      }
      if (command === "git" && state.failGitFetchFromRoot && args[0] === "fetch" && args[2] === state.failGitFetchFromRoot) {
        throw Object.assign(new Error("stubbed git fetch failure"), { stderr: "fetch refused" });
      }
      return actual.executeFile(command, args, options);
    },
  };
});

const { normalizeFabricConfig } = await import("../src/config.js");
const { WorktreeManager } = await import("../src/agents/worktree-manager.js");
const { resolveWorktreeBackend, ovnfsCheckoutName } = await import("../src/agents/ovnfs-worktree.js");

const ID = "cccccccc1234567890dddddddddddddddd";
const roots: string[] = [];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const initRepo = (): string => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-ovnfs-")));
  roots.push(base);
  const repo = path.join(base, "repo");
  const mount = path.join(base, "checkouts");
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  fs.mkdirSync(mount, { recursive: true });
  state.mountRoot = mount;
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(repo, "README.md"), "initial\n");
  fs.writeFileSync(path.join(repo, "sub", "app.ts"), "export const x = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "initial");
  return repo;
};

afterEach(() => {
  state.available = true;
  state.fusermountAvailable = true;
  state.failOvnfsRm = false;
  state.failGitCheckout = false;
  state.failGitFetchFromRoot = undefined;
  state.afterFork = undefined;
  state.checkouts.clear();
  state.calls.length = 0;
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("ovnfs worktree backend", () => {
  it("normalizes agents.worktree.backend config values", () => {
    expect(normalizeFabricConfig({ agents: { worktree: { backend: "auto" } } }).agents.worktree).toEqual({ backend: "auto" });
    expect(normalizeFabricConfig({ agents: { worktree: { backend: "ovnfs", branch: "feat/{name}" } } }).agents.worktree)
      .toEqual({ backend: "ovnfs", branch: "feat/{name}" });
    expect(normalizeFabricConfig({ agents: { worktree: { backend: "git" } } }).agents.worktree).toEqual({ backend: "git" });
    expect(normalizeFabricConfig({ agents: { worktree: { backend: "invalid" as unknown as "git" } } }).agents.worktree)
      .toEqual({});
  });

  it("resolves backend for undefined, git, auto, and ovnfs", async () => {
    expect(await resolveWorktreeBackend(undefined)).toBe("git");
    expect(await resolveWorktreeBackend("git")).toBe("git");
    expect(await resolveWorktreeBackend("auto")).toBe("ovnfs");
    expect(await resolveWorktreeBackend("ovnfs")).toBe("ovnfs");

    state.available = false;
    expect(await resolveWorktreeBackend("auto")).toBe("git");
    await expect(resolveWorktreeBackend("ovnfs")).rejects.toThrow(/ovnfs.*not available/i);
  });

  it("creates, preserves subdirectory, summarizes, and cleans up an ovnfs checkout", async () => {
    const repo = initRepo();
    const manager = new WorktreeManager();
    const lease = await manager.create(ID, path.join(repo, "sub"), "Review Fix!", true, { backend: "ovnfs" });

    expect(lease.backend).toBe("ovnfs");
    expect(lease.ovnfsName).toBe(ovnfsCheckoutName(ID, "Review Fix!"));
    expect(lease.path).toBe(path.join(state.mountRoot, lease.ovnfsName!));
    expect(lease.cwd).toBe(path.join(lease.path, "sub"));
    expect(lease.branch).toBe(`pi-fabric/review-fix-${ID.slice(0, 8)}`);
    expect(git(lease.path, "symbolic-ref", "--short", "HEAD").trim()).toBe(lease.branch);

    fs.writeFileSync(path.join(lease.path, "README.md"), "updated\n");
    const summary = await manager.summarize(ID);
    expect(summary).toMatchObject({
      path: lease.path,
      branch: lease.branch,
      changedFiles: ["README.md"],
      kept: true,
    });

    expect(await manager.cleanup(ID, true)).toBe(true);
    expect(fs.existsSync(lease.path)).toBe(false);
    expect(manager.get(ID)).toBeUndefined();
    // Idempotent when already cleaned
    expect(await manager.cleanup(ID, true)).toBe(false);
  });

  it("forks an existing ovnfs checkout instead of nesting ovnfs new", async () => {
    const repo = initRepo();
    const manager = new WorktreeManager();
    const parent = await manager.create(ID, repo, "parent", false, { backend: "ovnfs" });
    const childId = "dddddddd1234567890eeeeeeeeeeeeeeee";
    const child = await manager.create(childId, parent.path, "child", false, { backend: "ovnfs" });

    const forkCall = state.calls.find((c) => c.command === "ovnfs" && c.args[0] === "fork");
    expect(forkCall).toBeDefined();
    expect(forkCall!.args).toEqual(["fork", parent.ovnfsName, "--name", child.ovnfsName]);

    await manager.cleanup(childId, true);
    await manager.cleanup(ID, true);
  });

  it("fetches a startPoint missing from the forked checkout before branching", async () => {
    const repo = initRepo();
    const manager = new WorktreeManager();
    const parent = await manager.create(ID, repo, "parent", false, { backend: "ovnfs" });
    const parentBranch = git(parent.path, "symbolic-ref", "--short", "HEAD").trim();
    git(parent.path, "config", "user.name", "Test");
    git(parent.path, "config", "user.email", "test@example.invalid");
    git(parent.path, "checkout", "-qb", "side");
    fs.writeFileSync(path.join(parent.path, "side.txt"), "side\n");
    git(parent.path, "add", "side.txt");
    git(parent.path, "commit", "-qm", "side commit");
    const sideSha = git(parent.path, "rev-parse", "HEAD").trim();
    git(parent.path, "checkout", "-q", parentBranch);
    // Simulate a fork that lacks the upstream branch entirely.
    state.afterFork = (dest) => {
      git(dest, "branch", "-D", "side");
      git(dest, "reflog", "expire", "--expire=now", "--all");
      git(dest, "gc", "-q", "--prune=now");
    };
    const childId = "dddddddd1234567890eeeeeeeeeeeeeeee";
    const child = await manager.create(childId, parent.path, "child", false, {
      backend: "ovnfs",
      startPoint: "refs/heads/side",
    });

    const fetchCall = state.calls.find((c) => c.command === "git" && c.args[0] === "fetch");
    expect(fetchCall?.args).toEqual(["fetch", "--no-tags", parent.path, sideSha]);
    expect(git(child.path, "rev-parse", "HEAD").trim()).toBe(sideSha);
    expect(git(child.path, "symbolic-ref", "--short", "HEAD").trim()).toBe(child.branch);

    // A start point the fork already has branches directly, with no fetch.
    state.calls.length = 0;
    state.afterFork = undefined;
    const direct = await manager.create("ffffffff1234567890eeeeeeeeeeeeeeee", parent.path, "direct", false, {
      backend: "ovnfs",
      startPoint: "refs/heads/side",
    });
    expect(state.calls.some((c) => c.command === "git" && c.args[0] === "fetch")).toBe(false);
    expect(git(direct.path, "rev-parse", "HEAD").trim()).toBe(sideSha);
  });

  it("preserves commits in parent repo when cleanup runs with deleteBranch=false", async () => {
    const repo = initRepo();
    const manager = new WorktreeManager();
    const lease = await manager.create(ID, repo, "worker", false, { backend: "ovnfs" });

    fs.writeFileSync(path.join(lease.path, "README.md"), "committed change\n");
    git(lease.path, "add", "README.md");
    git(lease.path, "commit", "-qm", "worker commit");
    const workerSha = git(lease.path, "rev-parse", "HEAD").trim();

    expect(await manager.cleanup(ID, false)).toBe(true);
    expect(fs.existsSync(lease.path)).toBe(false);
    // Parent repo now has the preserved branch with the worker's commit.
    expect(git(repo, "rev-parse", `refs/heads/${lease.branch}`).trim()).toBe(workerSha);
  });

  it("fetches the advanced target tip into the ovnfs checkout before auto-rebasing", async () => {
    const repo = initRepo();
    const manager = new WorktreeManager();
    const lease = await manager.create(ID, repo, "worker", false, { backend: "ovnfs" });
    git(lease.path, "config", "user.name", "Test");
    git(lease.path, "config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(lease.path, "worker.txt"), "worker\n");
    git(lease.path, "add", "worker.txt");
    git(lease.path, "commit", "-qm", "worker commit");
    // The parent advances after the checkout copied its object store.
    fs.writeFileSync(path.join(repo, "root.txt"), "root\n");
    git(repo, "add", "root.txt");
    git(repo, "commit", "-qm", "parent advance");
    const targetHead = git(repo, "rev-parse", "HEAD").trim();
    expect(() => git(lease.path, "cat-file", "-e", `${targetHead}^{commit}`)).toThrow();

    const result = await manager.merge(ID, { strategy: "ff-only", autoRebase: true });
    expect(result).toMatchObject({ merged: true, rebased: true, rebasedOnto: targetHead });
    const targetBranch = git(repo, "symbolic-ref", "--short", "HEAD").trim();
    const fetchCall = state.calls.find((c) => c.command === "git" && c.args[0] === "fetch" && c.args[2] === repo);
    // Fetched by the advertised ref name, not a bare sha.
    expect(fetchCall?.args).toEqual(["fetch", "--no-tags", repo, `refs/heads/${targetBranch}`]);
    expect(git(repo, "rev-parse", "HEAD~1").trim()).toBe(targetHead);
  });

  it("parks like a failed rebase when the target tip cannot be fetched into the checkout", async () => {
    const repo = initRepo();
    const manager = new WorktreeManager();
    const lease = await manager.create(ID, repo, "worker", false, { backend: "ovnfs" });
    git(lease.path, "config", "user.name", "Test");
    git(lease.path, "config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(lease.path, "worker.txt"), "worker\n");
    git(lease.path, "add", "worker.txt");
    git(lease.path, "commit", "-qm", "worker commit");
    fs.writeFileSync(path.join(repo, "root.txt"), "root\n");
    git(repo, "add", "root.txt");
    git(repo, "commit", "-qm", "parent advance");
    state.failGitFetchFromRoot = repo;

    const result = await manager.merge(ID, { strategy: "ff-only", autoRebase: true });
    expect(result.rebased).toBeUndefined();
    expect(result).toMatchObject({ merged: false, parked: true, parkReason: "diverged" });
    expect(git(lease.path, "status", "--porcelain").trim()).toBe("");
  });

  it("refuses cleanup when branch ownership changed and rolls back on checkout failure", async () => {
    const repo = initRepo();
    const manager = new WorktreeManager();

    // Existing branch in parent repo is rejected without creating an ovnfs checkout.
    git(repo, "branch", "taken");
    await expect(manager.create(ID, repo, "test", false, { backend: "ovnfs", branch: "taken" })).rejects.toThrow(/already exists/i);
    expect(state.checkouts.size).toBe(0);

    // Checkout failure rolls back the ovnfs checkout.
    state.failGitCheckout = true;
    await expect(manager.create(ID, repo, "rollback", false, { backend: "ovnfs" })).rejects.toThrow(/stubbed git checkout failure/);
    expect(state.checkouts.size).toBe(0);
    state.failGitCheckout = false;

    // Ownership change blocks deleteBranch=true cleanup.
    const lease = await manager.create(ID, repo, "owner", false, { backend: "ovnfs" });
    git(lease.path, "checkout", "-qb", "other-branch");
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/ownership changed/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // Switch back and clean up cleanly.
    git(lease.path, "checkout", "-q", lease.branch);
    expect(await manager.cleanup(ID, true)).toBe(true);
  });

  it("falls back to standard git worktree when backend=auto and ovnfs is unavailable", async () => {
    state.available = false;
    const repo = initRepo();
    const manager = new WorktreeManager();
    const lease = await manager.create(ID, repo, "fallback", false, { backend: "auto" });
    expect(lease.backend).toBeUndefined();
    expect(fs.realpathSync.native(lease.path)).toBe(
      fs.realpathSync.native(path.join(repo, ".pi", "fabric", "worktrees", ID)),
    );
    await manager.cleanup(ID, true);
  });
});
