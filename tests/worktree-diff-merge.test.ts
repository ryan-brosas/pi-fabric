import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorktreeManager } from "../src/agents/worktree-manager.js";

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const createRepo = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fabric-wt-merge-")));
  roots.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(root, "b.txt"), "alpha\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("WorktreeManager diff and merge", () => {
  it("returns filtered and bounded diffs including untracked files", async () => {
    const root = createRepo();
    const manager = new WorktreeManager();
    const id = "diff0000111122223333444455556666";
    const lease = await manager.create(id, root, "diff-worker");

    fs.writeFileSync(path.join(lease.path, "a.txt"), "one\nchanged\n");
    fs.writeFileSync(path.join(lease.path, "b.txt"), "beta\n" + "line\n".repeat(400));
    fs.writeFileSync(path.join(lease.path, "new.txt"), "fresh\n");

    const filtered = await manager.diff(id, { files: ["a.txt"] });
    expect(filtered.changedFiles).toEqual(["a.txt"]);
    expect(filtered.untrackedFiles).toEqual([]);
    expect(filtered.patch).toContain("+changed");
    expect(filtered.patch).not.toContain("+beta");
    expect(filtered.truncated).toBe(false);

    const truncated = await manager.diff(id, { maxChars: 1000 });
    expect(truncated.changedFiles).toEqual(["a.txt", "b.txt", "new.txt"]);
    expect(truncated.untrackedFiles).toEqual(["new.txt"]);
    expect(truncated.patch.length).toBeLessThanOrEqual(1000);
    expect(truncated.truncated).toBe(true);

    await manager.cleanup(id, true);
  });

  it("refuses merging dirty worktrees or dirty target repositories", async () => {
    const root = createRepo();
    const manager = new WorktreeManager();
    const id = "dirty000111122223333444455556666";
    const lease = await manager.create(id, root, "dirty-worker");

    fs.writeFileSync(path.join(lease.path, "a.txt"), "uncommitted\n");
    await expect(manager.merge(id)).rejects.toThrow(/Worktree has uncommitted changes/);

    git(lease.path, "config", "user.name", "Worker");
    git(lease.path, "config", "user.email", "worker@example.invalid");
    git(lease.path, "add", "a.txt");
    git(lease.path, "commit", "-qm", "worker commit");

    fs.writeFileSync(path.join(root, "a.txt"), "dirty target\n");
    await expect(manager.merge(id)).rejects.toThrow(/Target repository has uncommitted changes/);
    // dryRun is allowed even if target has tracked edits, because merge-tree does not touch index/workdir.
    expect(await manager.merge(id, { dryRun: true })).toMatchObject({ merged: true, dryRun: true });

    git(root, "checkout", "--", "a.txt");
    await manager.cleanup(id, true);
  });

  it("detects merge conflicts in dryRun and merge without mutating target HEAD or working tree", async () => {
    const root = createRepo();
    const manager = new WorktreeManager();
    const id = "conf0000111122223333444455556666";
    const lease = await manager.create(id, root, "conflict-worker");

    git(lease.path, "config", "user.name", "Worker");
    git(lease.path, "config", "user.email", "worker@example.invalid");
    fs.writeFileSync(path.join(lease.path, "a.txt"), "worker side\n");
    git(lease.path, "add", "a.txt");
    git(lease.path, "commit", "-qm", "worker side");

    fs.writeFileSync(path.join(root, "a.txt"), "main side\n");
    git(root, "add", "a.txt");
    git(root, "commit", "-qm", "main side");
    const targetBefore = git(root, "rev-parse", "HEAD").trim();

    const dryConflict = await manager.merge(id, { dryRun: true });
    expect(dryConflict.merged).toBe(false);
    expect(dryConflict.dryRun).toBe(true);
    expect(dryConflict.conflicts?.some((entry) => entry.includes("a.txt"))).toBe(true);
    expect(git(root, "rev-parse", "HEAD").trim()).toBe(targetBefore);
    expect(git(root, "status", "--porcelain")).toBe("");

    const liveConflict = await manager.merge(id);
    expect(liveConflict.merged).toBe(false);
    expect(liveConflict.conflicts?.some((entry) => entry.includes("a.txt"))).toBe(true);
    expect(git(root, "rev-parse", "HEAD").trim()).toBe(targetBefore);
    expect(git(root, "status", "--porcelain")).toBe("");

    await manager.cleanup(id, true);
  });

  it("rejects ff-only on diverged branches and merges + squashes cleanly with cleanup", async () => {
    const root = createRepo();
    const manager = new WorktreeManager();

    const id1 = "ff000000111122223333444455556666";
    const lease1 = await manager.create(id1, root, "ff-worker");
    git(lease1.path, "config", "user.name", "Worker");
    git(lease1.path, "config", "user.email", "worker@example.invalid");
    fs.writeFileSync(path.join(lease1.path, "a.txt"), "ff edit\n");
    git(lease1.path, "add", "a.txt");
    git(lease1.path, "commit", "-qm", "ff edit");

    // Diverge target cleanly on a different file b.txt
    fs.writeFileSync(path.join(root, "b.txt"), "diverged\n");
    git(root, "add", "b.txt");
    git(root, "commit", "-qm", "diverge main");

    const ffRejected = await manager.merge(id1, { strategy: "ff-only" });
    expect(ffRejected.merged).toBe(false);
    expect(ffRejected.conflicts?.[0]).toContain("fast-forward");

    const merged = await manager.merge(id1, { strategy: "merge", cleanup: true, deleteBranch: true });
    expect(merged).toMatchObject({ merged: true, strategy: "merge", cleanedUp: true });
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("ff edit\n");
    expect(fs.existsSync(lease1.path)).toBe(false);
    expect(git(root, "branch", "--list", lease1.branch)).toBe("");

    // Now test squash strategy
    const id2 = "sq000000111122223333444455556666";
    const lease2 = await manager.create(id2, root, "squash-worker");
    git(lease2.path, "config", "user.name", "Worker");
    git(lease2.path, "config", "user.email", "worker@example.invalid");
    fs.writeFileSync(path.join(lease2.path, "b.txt"), "squashed\n");
    git(lease2.path, "add", "b.txt");
    git(lease2.path, "commit", "-qm", "squash commit 1");
    fs.writeFileSync(path.join(lease2.path, "c.txt"), "extra file\n");
    git(lease2.path, "add", "c.txt");
    git(lease2.path, "commit", "-qm", "squash commit 2");

    const squashed = await manager.merge(id2, {
      strategy: "squash",
      commitMessage: "feat: squash worker output",
      cleanup: true,
      deleteBranch: true,
    });
    expect(squashed).toMatchObject({ merged: true, strategy: "squash", cleanedUp: true });
    expect(git(root, "log", "-1", "--pretty=%s").trim()).toBe("feat: squash worker output");
    expect(fs.readFileSync(path.join(root, "c.txt"), "utf8")).toBe("extra file\n");
  });

  it("auto-commits dirty worktrees, parks cleanly when parent has tracked edits, and serializes concurrent merges", async () => {
    const root = createRepo();
    const manager = new WorktreeManager();

    const id1 = "auto0000111122223333444455556666";
    const lease1 = await manager.create(id1, root, "auto-worker-1");
    fs.writeFileSync(path.join(lease1.path, "a.txt"), "one\nauto-one\n");
    fs.writeFileSync(path.join(lease1.path, "extra1.txt"), "added-one\n");

    const id2 = "auto0000777788889999aaaabbbbcccc";
    const lease2 = await manager.create(id2, root, "auto-worker-2");
    fs.writeFileSync(path.join(lease2.path, "b.txt"), "beta-two\n");

    fs.writeFileSync(path.join(root, "a.txt"), "user uncommitted edit\n");
    const parked = await manager.merge(id1, { autoCommit: true, parkOnDirtyParent: true });
    expect(parked.merged).toBe(false);
    expect(parked.parked).toBe(true);
    expect(parked.parkReason).toBe("dirty_parent");
    expect(parked.committed).toBe(true);
    expect(parked.commitSha).toBeTruthy();
    expect(parked.patch).toContain("+auto-one");
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("user uncommitted edit\n");

    git(root, "checkout", "--", "a.txt");
    const [res1, res2] = await Promise.all([
      manager.merge(id1, { autoCommit: true, cleanup: true, deleteBranch: true }),
      manager.merge(id2, { autoCommit: true, cleanup: true, deleteBranch: true }),
    ]);
    expect(res1).toMatchObject({ merged: true, cleanedUp: true });
    expect(res2).toMatchObject({ merged: true, committed: true, cleanedUp: true });
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("one\nauto-one\n");
    expect(fs.readFileSync(path.join(root, "extra1.txt"), "utf8")).toBe("added-one\n");
    expect(fs.readFileSync(path.join(root, "b.txt"), "utf8")).toBe("beta-two\n");
  });

  it("executes quoted setup commands cleanly in leased worktrees", async () => {
    const root = createRepo();
    const manager = new WorktreeManager();
    const id = "setup000111122223333444455556666";
    const lease = await manager.create(id, root, "quoted-setup");

    await manager.setup(id, 'node -e "require(\'fs\').writeFileSync(\'quoted-setup.txt\',\'ok\')"');
    expect(fs.readFileSync(path.join(lease.path, "quoted-setup.txt"), "utf8")).toBe("ok");

    await manager.cleanup(id, true);
  });

  it("parks semantic merge conflicts when post-merge verification fails in a speculative trial worktree", async () => {
    const root = createRepo();
    fs.writeFileSync(path.join(root, "lib.mjs"), "export const version = 1;\n");
    fs.writeFileSync(path.join(root, "consumer.mjs"), "export const expectedVersion = 1;\n");
    fs.writeFileSync(
      path.join(root, "verify.mjs"),
      [
        'import { version } from "./lib.mjs";',
        'import { expectedVersion } from "./consumer.mjs";',
        "if (version === 2 && expectedVersion === 3) {",
        '  console.error("semantic conflict: version 2 incompatible with expectedVersion 3");',
        "  process.exit(1);",
        "}",
        "",
      ].join("\n"),
    );
    git(root, "add", ".");
    git(root, "commit", "-qm", "add semantic verify harness");

    const manager = new WorktreeManager();
    const idA = "semA0000111122223333444455556666";
    const idB = "semB0000111122223333444455556666";
    const leaseA = await manager.create(idA, root, "semantic-a");
    const leaseB = await manager.create(idB, root, "semantic-b");

    git(leaseA.path, "config", "user.name", "Worker A");
    git(leaseA.path, "config", "user.email", "a@example.invalid");
    fs.writeFileSync(path.join(leaseA.path, "lib.mjs"), "export const version = 2;\n");
    git(leaseA.path, "add", "lib.mjs");
    git(leaseA.path, "commit", "-qm", "bump version in lib.mjs");

    git(leaseB.path, "config", "user.name", "Worker B");
    git(leaseB.path, "config", "user.email", "b@example.invalid");
    fs.writeFileSync(path.join(leaseB.path, "consumer.mjs"), "export const expectedVersion = 3;\n");
    git(leaseB.path, "add", "consumer.mjs");
    git(leaseB.path, "commit", "-qm", "require version 3 in consumer.mjs");

    const gateDirsBefore = new Set(
      fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith("pf-merge-gate-")),
    );

    const mergeA = await manager.merge(idA, {
      verify: { command: "node verify.mjs" },
      onlyWhenBaseMoved: true,
      cleanup: true,
      deleteBranch: true,
    });
    expect(mergeA.merged).toBe(true);
    const headAfterA = git(root, "rev-parse", "HEAD").trim();

    const mergeB = await manager.merge(idB, {
      verify: { command: "node verify.mjs" },
      onlyWhenBaseMoved: true,
    });
    expect(mergeB.merged).toBe(false);
    expect(mergeB.parked).toBe(true);
    expect(mergeB.parkReason).toBe("post_merge_verify_failed");
    expect(mergeB.postMergeVerify).toMatchObject({
      passed: false,
      exitCode: 1,
      command: "node verify.mjs",
    });
    expect(mergeB.postMergeVerify?.outputTail).toContain("semantic conflict");
    expect(mergeB.conflicts?.[0]).toContain("Post-merge verification failed");
    expect(mergeB.patch).toContain("+export const expectedVersion = 3;");
    expect(git(root, "rev-parse", "HEAD").trim()).toBe(headAfterA);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(root, "worktree", "list")).not.toContain("pf-merge-gate-");
    const newGateDirs = fs
      .readdirSync(os.tmpdir())
      .filter((entry) => entry.startsWith("pf-merge-gate-") && !gateDirsBefore.has(entry));
    expect(newGateDirs).toEqual([]);

    await manager.cleanup(idB, true);
  });

  it("merges when post-merge verification passes on combined tree and skips trial worktree when base is unchanged", async () => {
    const root = createRepo();
    fs.writeFileSync(path.join(root, "lib.mjs"), "export const value = 0;\n");
    fs.writeFileSync(path.join(root, "consumer.mjs"), "export const offset = 0;\n");
    fs.writeFileSync(
      path.join(root, "verify.mjs"),
      [
        'import { value } from "./lib.mjs";',
        'import { offset } from "./consumer.mjs";',
        "if (value < 0 || offset < 0) process.exit(1);",
        "",
      ].join("\n"),
    );
    git(root, "add", ".");
    git(root, "commit", "-qm", "add passing verify harness");

    const manager = new WorktreeManager();

    // Unchanged base fast-path: onlyWhenBaseMoved skips trial worktree when HEAD === baseRef.
    const idFast = "fast0000111122223333444455556666";
    const leaseFast = await manager.create(idFast, root, "fast-path");
    git(leaseFast.path, "config", "user.name", "Fast");
    git(leaseFast.path, "config", "user.email", "fast@example.invalid");
    fs.writeFileSync(path.join(leaseFast.path, "lib.mjs"), "export const value = 10;\n");
    git(leaseFast.path, "add", "lib.mjs");
    git(leaseFast.path, "commit", "-qm", "update value");

    // Create second worktree from original base before merging idFast so idPass sees moved base.
    const idPass = "pass0000111122223333444455556666";
    const leasePass = await manager.create(idPass, root, "passing-verify");
    git(leasePass.path, "config", "user.name", "Pass");
    git(leasePass.path, "config", "user.email", "pass@example.invalid");
    fs.writeFileSync(path.join(leasePass.path, "consumer.mjs"), "export const offset = 5;\n");
    git(leasePass.path, "add", "consumer.mjs");
    git(leasePass.path, "commit", "-qm", "update offset");

    const fastResult = await manager.merge(idFast, {
      verify: { command: 'node -e "process.exit(1)"' },
      onlyWhenBaseMoved: true,
      cleanup: true,
      deleteBranch: true,
    });
    expect(fastResult.merged).toBe(true);
    expect(fastResult.postMergeVerify).toBeUndefined();
    expect(fastResult.cleanedUp).toBe(true);

    // Base has now moved past idPass.baseRef, so speculative trial worktree executes and passes.
    const passResult = await manager.merge(idPass, {
      verify: { command: "node verify.mjs" },
      onlyWhenBaseMoved: true,
      cleanup: true,
      deleteBranch: true,
    });
    expect(passResult.merged).toBe(true);
    expect(passResult.cleanedUp).toBe(true);
    expect(passResult.postMergeVerify).toMatchObject({
      passed: true,
      exitCode: 0,
      command: "node verify.mjs",
    });
    expect(fs.readFileSync(path.join(root, "lib.mjs"), "utf8")).toBe("export const value = 10;\n");
    expect(fs.readFileSync(path.join(root, "consumer.mjs"), "utf8")).toBe("export const offset = 5;\n");
    expect(git(root, "worktree", "list")).not.toContain("pf-merge-gate-");
  });
});
