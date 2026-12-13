import path from "node:path";
import type { FabricRisk } from "../protocol.js";

const pathWithinRoot = (root: string, target: string): boolean => {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

export class FabricSessionApprovals {
  readonly approvedRisks = new Set<FabricRisk>();
  readonly scopedGrants: Array<{ risk: FabricRisk; root: string }> = [];
  readonly #taintSources = new Set<string>();
  #generation = 0;
  #permissions: Promise<import("./permission-queue.js").FabricPermissionQueue> | undefined;
  #loadedPermissions: import("./permission-queue.js").FabricPermissionQueue | undefined;
  #tail: Promise<void> = Promise.resolve();

  get generation(): number {
    return this.#generation;
  }
  get isTainted(): boolean {
    return this.#taintSources.size > 0;
  }
  get taintSources(): string[] {
    return [...this.#taintSources];
  }

  grantScope(risk: FabricRisk, root: string): void {
    const resolved = path.resolve(root);
    if (!this.scopedGrants.some((entry) => entry.risk === risk && entry.root === resolved)) {
      this.scopedGrants.push({ risk, root: resolved });
    }
  }

  hasScopedGrant(risk: FabricRisk, targetPath: string): boolean {
    return this.scopedGrants.some(
      (entry) => entry.risk === risk && pathWithinRoot(entry.root, targetPath),
    );
  }

  markTainted(source: string): void {
    const trimmed = source.trim();
    if (trimmed) this.#taintSources.add(trimmed);
  }

  clearTaint(): void {
    this.#taintSources.clear();
  }

  permissions(): Promise<import("./permission-queue.js").FabricPermissionQueue> {
    if (this.#permissions) return this.#permissions;
    const generation = this.#generation;
    return (this.#permissions = import("./permission-queue.js").then(
      ({ FabricPermissionQueue }) => {
        const queue = new FabricPermissionQueue();
        if (this.#generation === generation) this.#loadedPermissions = queue;
        return queue;
      },
    ));
  }

  /** Synchronously return the already-loaded permission queue, preserving lazy startup. */
  peekPermissions(): import("./permission-queue.js").FabricPermissionQueue | undefined {
    return this.#loadedPermissions;
  }

  clear(): void {
    this.#generation++;
    this.approvedRisks.clear();
    this.scopedGrants.length = 0;
    this.#taintSources.clear();
    const previous = this.#permissions;
    this.#permissions = undefined;
    this.#loadedPermissions = undefined;
    void previous?.then(
      (queue) => queue.clear(),
      () => {},
    );
  }

  async serialize<T>(request: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release: (() => void) | undefined;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await request();
    } finally {
      release?.();
    }
  }
}
