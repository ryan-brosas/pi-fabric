import type { CodingPipelineAutoMergeInput, CodingPipelineVerifyInput } from "../agents/types.js";
import type { VerifyOraclePolicy, VerifySandboxMode } from "../core/verify-types.js";

const AUTO_MERGE_BOOLEAN_FIELDS = [
  "cleanup",
  "deleteBranch",
  "parkOnDirtyParent",
  "verifyAfterMerge",
  "autoRebase",
] as const;

const isVerifySandboxMode = (value: unknown): value is VerifySandboxMode =>
  value === "off" || value === "auto" || value === "bwrap" || value === "sandbox-exec";

const isVerifyOraclePolicy = (value: unknown): value is VerifyOraclePolicy =>
  typeof value === "boolean" || value === "existing" || value === "strict";

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Validate and strip unknown fields from a `verify` configuration input. */
export const sanitizeVerifyInput = (raw: unknown): CodingPipelineVerifyInput | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    if (!raw.trim()) throw new Error("verify command must be a non-empty string");
    return raw;
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.command !== undefined && (typeof obj.command !== "string" || !obj.command.trim())) {
      throw new Error("verify.command must be a non-empty string");
    }
    if (
      obj.maxFixRounds !== undefined &&
      (typeof obj.maxFixRounds !== "number" || !Number.isFinite(obj.maxFixRounds))
    ) {
      throw new Error("verify.maxFixRounds must be a finite number");
    }
    if (obj.timeoutMs !== undefined && (typeof obj.timeoutMs !== "number" || !Number.isFinite(obj.timeoutMs))) {
      throw new Error("verify.timeoutMs must be a finite number");
    }
    if (
      obj.maxOutputChars !== undefined &&
      (typeof obj.maxOutputChars !== "number" || !Number.isFinite(obj.maxOutputChars))
    ) {
      throw new Error("verify.maxOutputChars must be a finite number");
    }
    if (obj.sandbox !== undefined && !isVerifySandboxMode(obj.sandbox)) {
      throw new Error(`Invalid verify.sandbox: ${String(obj.sandbox)}`);
    }
    if (obj.allowNetwork !== undefined && typeof obj.allowNetwork !== "boolean") {
      throw new Error("verify.allowNetwork must be a boolean");
    }
    if (obj.envAllowlist !== undefined && !isStringArray(obj.envAllowlist)) {
      throw new Error("verify.envAllowlist must be an array of strings");
    }
    if (obj.protectTests !== undefined && !isVerifyOraclePolicy(obj.protectTests)) {
      throw new Error(`Invalid verify.protectTests: ${String(obj.protectTests)}`);
    }
    if (obj.protectedTestPatterns !== undefined && !isStringArray(obj.protectedTestPatterns)) {
      throw new Error("verify.protectedTestPatterns must be an array of strings");
    }
    return {
      ...(typeof obj.command === "string" ? { command: obj.command } : {}),
      ...(typeof obj.maxFixRounds === "number" ? { maxFixRounds: obj.maxFixRounds } : {}),
      ...(typeof obj.timeoutMs === "number" ? { timeoutMs: obj.timeoutMs } : {}),
      ...(typeof obj.maxOutputChars === "number" ? { maxOutputChars: obj.maxOutputChars } : {}),
      ...(obj.sandbox !== undefined ? { sandbox: obj.sandbox } : {}),
      ...(typeof obj.allowNetwork === "boolean" ? { allowNetwork: obj.allowNetwork } : {}),
      ...(obj.envAllowlist !== undefined ? { envAllowlist: obj.envAllowlist } : {}),
      ...(obj.protectTests !== undefined ? { protectTests: obj.protectTests } : {}),
      ...(obj.protectedTestPatterns !== undefined
        ? { protectedTestPatterns: obj.protectedTestPatterns }
        : {}),
    };
  }
  throw new Error("Invalid verify configuration");
};

/** Validate and strip unknown fields from an `autoMerge` configuration input. */
export const sanitizeAutoMergeInput = (raw: unknown): CodingPipelineAutoMergeInput | undefined => {
  if (raw === undefined || typeof raw === "boolean") return raw;
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (
      obj.strategy !== undefined &&
      obj.strategy !== "ff-only" &&
      obj.strategy !== "merge" &&
      obj.strategy !== "squash"
    ) {
      throw new Error(`Invalid autoMerge strategy: ${String(obj.strategy)}`);
    }
    for (const field of AUTO_MERGE_BOOLEAN_FIELDS) {
      if (obj[field] !== undefined && typeof obj[field] !== "boolean") {
        throw new Error(`autoMerge.${field} must be a boolean`);
      }
    }
    if (obj.commitMessage !== undefined && typeof obj.commitMessage !== "string") {
      throw new Error("autoMerge.commitMessage must be a string");
    }
    return {
      ...(obj.strategy !== undefined ? { strategy: obj.strategy } : {}),
      ...(typeof obj.cleanup === "boolean" ? { cleanup: obj.cleanup } : {}),
      ...(typeof obj.deleteBranch === "boolean" ? { deleteBranch: obj.deleteBranch } : {}),
      ...(typeof obj.parkOnDirtyParent === "boolean" ? { parkOnDirtyParent: obj.parkOnDirtyParent } : {}),
      ...(typeof obj.commitMessage === "string" ? { commitMessage: obj.commitMessage } : {}),
      ...(typeof obj.verifyAfterMerge === "boolean" ? { verifyAfterMerge: obj.verifyAfterMerge } : {}),
      ...(typeof obj.autoRebase === "boolean" ? { autoRebase: obj.autoRebase } : {}),
    };
  }
  throw new Error("Invalid autoMerge configuration");
};

/** Validate and normalize `verify` and `autoMerge` properties on a payload or param record. */
export const sanitizePipelineFields = <T extends Record<string, unknown>>(record: T): T => {
  const hasVerify = "verify" in record;
  const hasAutoMerge = "autoMerge" in record;
  if (!hasVerify && !hasAutoMerge) return record;
  const next: Record<string, unknown> = { ...record };
  if (hasVerify) {
    const sanitized = sanitizeVerifyInput(record.verify);
    if (sanitized !== undefined) next.verify = sanitized;
    else delete next.verify;
  }
  if (hasAutoMerge) {
    const sanitized = sanitizeAutoMergeInput(record.autoMerge);
    if (sanitized !== undefined) next.autoMerge = sanitized;
    else delete next.autoMerge;
  }
  return next as T;
};
