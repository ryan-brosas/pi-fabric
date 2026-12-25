import type { spawnSync } from "node:child_process";

export function checkNativeRust(run?: typeof spawnSync): void;
