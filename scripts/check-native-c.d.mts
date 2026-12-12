export type NativeCompilerDiagnostic = {
  file: string;
  line: number;
  col?: number;
  severity: "error" | "warning";
  message: string;
};

export const STRICT_CFLAGS: readonly string[];

export function parseCompilerDiagnostics(
  output: string,
  cwd?: string,
): NativeCompilerDiagnostic[];
