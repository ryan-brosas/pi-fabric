/**
 * Pure helpers for crash-resume checkpoints of coding pipeline factory jobs.
 * No I/O and no heavy imports: only protocol types.
 */
import type { OracleBaselineSnapshot } from "../agents/verify-security.js";
import type { CodingPipelineCheckpointStage, DaemonFactoryJobCheckpoint } from "./protocol.js";

const CHECKPOINT_VERSION = 1 as const;

export const STAGE_ORDER: readonly CodingPipelineCheckpointStage[] = [
  "worktree_ready",
  "initial_turn_done",
  "verify_repair",
  "committed",
  "merged",
];

const stageRank = (stage: CodingPipelineCheckpointStage): number => STAGE_ORDER.indexOf(stage);

/** True when `stage` is at or past `min` in pipeline order. Unknown stages are never at least anything. */
export function stageAtLeast(
  stage: CodingPipelineCheckpointStage,
  min: CodingPipelineCheckpointStage,
): boolean {
  const a = stageRank(stage);
  const b = stageRank(min);
  return a >= 0 && b >= 0 && a >= b;
}

/** A checkpoint may be resumed only when recovery marked it resumable and its inputs still hold. */
export function canResumeCheckpoint(
  checkpoint: DaemonFactoryJobCheckpoint | undefined | null,
  ctx: { worktreeExists: boolean; conversationId: string | undefined },
): boolean {
  if (!checkpoint) return false;
  if (checkpoint.version !== CHECKPOINT_VERSION) return false;
  if (checkpoint.resumable !== true) return false;
  if (stageRank(checkpoint.stage) < 0) return false;
  if (!ctx.conversationId || checkpoint.conversationId !== ctx.conversationId) return false;
  if (!ctx.worktreeExists && !(checkpoint.stage === "merged" && checkpoint.merge?.cleanedUp === true)) {
    return false;
  }
  return true;
}

/** JSON-safe oracle baseline. Map/Set/Buffer-like inputs are normalized to plain data. */
export interface SerializedOracleBaseline {
  cwd: string;
  isGitRepo: boolean;
  headSha?: string;
  capturedAt: number;
  files: Record<string, string>;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hashToString = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  return undefined;
};

const normalizeFiles = (files: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  const put = (key: unknown, value: unknown) => {
    const hash = hashToString(value);
    if (typeof key === "string" && hash !== undefined) out[key] = hash;
  };
  if (files instanceof Map) {
    for (const [key, value] of files) put(key, value);
  } else if (files instanceof Set) {
    for (const key of files) put(key, "");
  } else if (Array.isArray(files)) {
    for (const entry of files) {
      if (Array.isArray(entry)) put(entry[0], entry[1]);
    }
  } else if (isPlainRecord(files)) {
    for (const [key, value] of Object.entries(files)) put(key, value);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
};

export function serializeOracleBaseline(
  baseline: OracleBaselineSnapshot | undefined,
): SerializedOracleBaseline | undefined {
  if (!baseline) return undefined;
  return {
    cwd: baseline.cwd,
    isGitRepo: baseline.isGitRepo,
    ...(baseline.headSha !== undefined ? { headSha: baseline.headSha } : {}),
    capturedAt: baseline.capturedAt,
    files: normalizeFiles(baseline.files),
  };
}

/** Returns undefined for anything that is not a well-formed serialized baseline (fail closed). */
export function deserializeOracleBaseline(value: unknown): OracleBaselineSnapshot | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (typeof value.cwd !== "string") return undefined;
  if (typeof value.isGitRepo !== "boolean") return undefined;
  if (typeof value.capturedAt !== "number" || !Number.isFinite(value.capturedAt)) return undefined;
  if (value.headSha !== undefined && typeof value.headSha !== "string") return undefined;
  if (value.files !== undefined && !isPlainRecord(value.files)) return undefined;
  return {
    cwd: value.cwd,
    isGitRepo: value.isGitRepo,
    ...(value.headSha !== undefined ? { headSha: value.headSha } : {}),
    capturedAt: value.capturedAt,
    files: normalizeFiles(value.files),
  };
}

type CheckpointPatchFields = Omit<DaemonFactoryJobCheckpoint, "version" | "updatedAt">;

/** Undefined values are ignored so callers can pass optional fields straight through. */
export type CheckpointPatch = { [K in keyof CheckpointPatchFields]?: CheckpointPatchFields[K] | undefined } & {
  updatedAt?: number;
};

/**
 * Merge `patch` onto `prev`. Fills version/attempt/updatedAt, keeps earlier fields,
 * and never moves `stage` backwards. Throws when no stage/conversationId can be resolved.
 */
export function buildCheckpoint(
  prev: DaemonFactoryJobCheckpoint | undefined,
  patch: CheckpointPatch,
  now: () => number = Date.now,
): DaemonFactoryJobCheckpoint {
  const defined = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as CheckpointPatch;
  const stage =
    prev && defined.stage && !stageAtLeast(defined.stage, prev.stage)
      ? prev.stage
      : (defined.stage ?? prev?.stage);
  const conversationId = defined.conversationId ?? prev?.conversationId;
  if (!stage) throw new Error("buildCheckpoint requires a stage when there is no previous checkpoint");
  if (!conversationId) {
    throw new Error("buildCheckpoint requires a conversationId when there is no previous checkpoint");
  }
  return {
    ...prev,
    ...(defined as Partial<DaemonFactoryJobCheckpoint>),
    resumable: defined.resumable ?? prev?.resumable ?? false,
    version: CHECKPOINT_VERSION,
    attempt: defined.attempt ?? prev?.attempt ?? 0,
    stage,
    conversationId,
    updatedAt: defined.updatedAt ?? now(),
  };
}
