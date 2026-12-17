export type VerifySandboxMode = "off" | "auto" | "bwrap" | "sandbox-exec";
export type VerifyAppliedSandbox = "bwrap" | "sandbox-exec" | "env-only" | "off";
export type VerifyOraclePolicy = boolean | "existing" | "strict";

export interface CodingPipelineVerifyAttempt {
  round: number;
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  outputTail: string;
  timedOut?: boolean;
  sandbox?: VerifyAppliedSandbox;
  sandboxDowngradeReason?: string;
  oracleTampered?: boolean;
  tamperedFiles?: string[];
  diagnostics?: readonly string[];
}
