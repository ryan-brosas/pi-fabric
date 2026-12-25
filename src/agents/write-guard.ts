import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Child write confinement passed by the parent as PI_FABRIC_WRITE_POLICY. */
export interface FabricWritePolicy {
  readOnly: boolean;
  /** Canonical absolute roots; empty with readOnly. */
  writableRoots: string[];
  shell: "deny" | "unconfined";
  /** Canonical absolute roots denied for read/list/search and write tools. */
  deniedReadRoots?: string[];
}

const DENY_ALL: FabricWritePolicy = { readOnly: true, writableRoots: [], shell: "deny" };
const WRITE_TOOLS = new Set(["write", "edit", "agy_write", "agy_edit"]);
const READ_TOOLS = new Set(["read", "grep", "find", "ls", "agy_read"]);
const FILE_READ_TOOLS = new Set(["read", "agy_read"]);
const SHELL_TOOLS = new Set(["bash", "powershell", "agy_bash"]);

export const REQUIRED_ANTIGRAVITY_GATE_TOOLS = [
  "agy_bash",
  "agy_write",
  "agy_edit",
  "agy_read",
  "agy_tool",
] as const;

/** Return required Antigravity gate tools absent from activeTools (empty when all-tool gate coverage is active). */
export const missingAntigravityGateTools = (activeTools: readonly string[]): string[] => {
  const active = new Set(activeTools);
  return REQUIRED_ANTIGRAVITY_GATE_TOOLS.filter((name) => !active.has(name));
};

/** Malformed policy text fails closed to read-only with shell denied. */
export const readWritePolicy = (
  raw = process.env.PI_FABRIC_WRITE_POLICY,
): FabricWritePolicy | undefined => {
  if (raw === undefined || raw === "") return undefined;
  try {
    const value = JSON.parse(raw) as Partial<FabricWritePolicy>;
    const roots = value.writableRoots;
    const denied = value.deniedReadRoots;
    if (
      typeof value.readOnly !== "boolean" ||
      (value.shell !== "deny" && value.shell !== "unconfined") ||
      !Array.isArray(roots) ||
      roots.some((root) => typeof root !== "string" || !path.isAbsolute(root)) ||
      (denied !== undefined && (!Array.isArray(denied) || denied.some((root) => typeof root !== "string" || !path.isAbsolute(root))))
    ) return DENY_ALL;
    return {
      readOnly: value.readOnly,
      writableRoots: value.readOnly ? [] : roots,
      shell: value.shell,
      ...(denied && denied.length > 0 ? { deniedReadRoots: denied } : {}),
    };
  } catch {
    return DENY_ALL;
  }
};

export const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

// Mirrors Pi's write/edit resolution (unicode spaces, @ prefix, ~, file://).
const resolveToolPath = (input: string, cwd: string): string => {
  let value = input.replace(/[  -   　]/g, " ");
  if (value.startsWith("@")) value = value.slice(1);
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return path.join(os.homedir(), value.slice(2));
  }
  if (/^file:\/\//.test(value)) return fileURLToPath(value);
  return path.resolve(cwd, value);
};

/** Real path of the target or its nearest existing ancestor; throws on dangling links. */
const nearestRealPath = (target: string): string => {
  let current = target;
  for (;;) {
    let exists = true;
    try {
      fs.lstatSync(current);
    } catch {
      exists = false;
    }
    if (exists) return path.join(fs.realpathSync(current), path.relative(current, target));
    const parent = path.dirname(current);
    if (parent === current) throw new Error("no existing ancestor");
    current = parent;
  }
};

/** Return a refusal reason, or undefined when the policy allows the call. */
export const writePolicyDenial = (
  policy: FabricWritePolicy,
  toolName: string,
  input: unknown,
  cwd: string,
): string | undefined => {
  if (toolName === "agy_tool") {
    return `Fabric write policy refuses ${toolName}: generic Antigravity tool cannot be confined under an active Fabric write policy`;
  }
  if (SHELL_TOOLS.has(toolName)) {
    return policy.shell === "unconfined"
      ? undefined
      : `Fabric write policy refuses ${toolName}: shell commands cannot be confined; the parent must request shell: "unconfined"`;
  }
  const args = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
  const deniedReads = policy.deniedReadRoots;
  if (deniedReads && deniedReads.length > 0 && (READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName))) {
    const rawReadTarget = [
      args.path,
      args.file_path,
      args.filePath,
      args.TargetFile,
      args.AbsolutePath,
      args.cwd,
      args.dir,
      args.directory,
    ].find((value) => typeof value === "string" && value.length > 0) as string | undefined;
    if (rawReadTarget === undefined && (FILE_READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName))) {
      return `Fabric write policy refuses ${toolName}: no path argument`;
    }
    try {
      const lexical = resolveToolPath(rawReadTarget ?? cwd, cwd);
      const real = nearestRealPath(lexical);
      if (deniedReads.some((root) => isInside(root, lexical) || isInside(root, real))) {
        return `Fabric write policy refuses ${toolName} inside denied read root: ${rawReadTarget ?? cwd}`;
      }
    } catch {
      return `Fabric write policy refuses ${toolName} inside denied read root: ${rawReadTarget ?? cwd}`;
    }
  }
  if (!WRITE_TOOLS.has(toolName)) return undefined;
  if (policy.readOnly) return `Fabric write policy refuses ${toolName}: this agent is read-only`;
  const raw = [args.path, args.file_path, args.filePath, args.TargetFile, args.AbsolutePath].find(
    (value) => typeof value === "string" && value.length > 0,
  );
  if (typeof raw !== "string" || raw === "") return `Fabric write policy refuses ${toolName}: no path argument`;
  try {
    const lexical = resolveToolPath(raw, cwd);
    const real = nearestRealPath(lexical);
    if (
      policy.writableRoots.some((root) => isInside(root, lexical)) &&
      policy.writableRoots.some((root) => isInside(root, real))
    ) return undefined;
  } catch {
    // Unresolvable paths fail closed.
  }
  return `Fabric write policy refuses ${toolName} outside writable roots: ${raw}`;
};

/** Child-side guard loaded by the worker with -e only when a policy is set. */
export default function fabricWriteGuard(pi: ExtensionAPI): void {
  const policy = readWritePolicy();
  if (!policy) return;
  const verifyAntigravityCoverage = (context: { model?: { provider?: unknown } | undefined }): void => {
    if (context.model?.provider !== "antigravity") return;
    const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
    const missing = missingAntigravityGateTools(active);
    if (missing.length === 0) return;
    try {
      fs.writeSync(
        2,
        `\nFabric write policy requires full Antigravity gate coverage (AGY_APPROVALS=dedicated, AGY_APPROVALS_GATE_TOOLS=all); missing active tools: ${missing.join(", ")}\n`,
      );
    } catch {
      // Exit code still fails closed.
    }
    process.exit(1);
  };
  pi.on("context", (_event, context) => { verifyAntigravityCoverage(context); });
  pi.on("context_with_system", (_event, context) => { verifyAntigravityCoverage(context); });
  pi.on("before_provider_request", (_event, context) => { verifyAntigravityCoverage(context); });
  pi.on("tool_call", (event, context) => {
    const reason = writePolicyDenial(policy, event.toolName, event.input, context.cwd);
    return reason ? { block: true, reason } : undefined;
  });
}
