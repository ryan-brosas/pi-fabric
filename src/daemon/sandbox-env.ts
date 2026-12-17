import fs from "node:fs";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type {
  ExecutionEnv,
  ExecutionError,
  Result,
  ShellExecOptions,
  ShellExecResult,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { buildOsSandboxPrefix, type DetectedOsSandbox } from "../agents/os-sandbox.js";
import {
  buildVerifyEnv,
  defaultDeniedVerifyReadRoots,
  resolveVerifySandbox,
  resolveWorktreeGitRoBinds,
  type ResolvedVerifySandbox,
} from "../agents/verify-security.js";
import type { FabricWritePolicy } from "../agents/write-guard.js";
import type { DaemonBashSandboxMode } from "./protocol.js";

/**
 * Same tmpfs scratch dirs `executeVerifyProcess` creates right after `--tmpfs /tmp`; the stripped env
 * from `buildVerifyEnv(..., { sandbox: "bwrap" })` points HOME and caches at them.
 */
const BWRAP_TMPFS_DIRS: readonly string[] = [
  "/tmp/.pi-verify-home",
  "/tmp/.pi-verify-cache/bun",
  "/tmp/.pi-verify-cache/npm",
  "/tmp/.pi-verify-cache/xdg",
  "/tmp/.pi-verify-cache/uv",
];

const SECRET_ENV_NAME_PATTERN =
  /(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)|^(?:AWS_|GITHUB_TOKEN$|GH_TOKEN$|PI_FABRIC_)/i;

export type DaemonExecutionWritePolicy = Partial<Pick<FabricWritePolicy, "readOnly" | "writableRoots" | "deniedReadRoots">>;

export interface DaemonExecutionEnvOptions {
  cwd: string;
  mode?: DaemonBashSandboxMode | undefined;
  writePolicy?: DaemonExecutionWritePolicy | undefined;
  allowNetwork?: boolean | undefined;
  envAllowlist?: readonly string[] | undefined;
  probe?: ((detected: DetectedOsSandbox) => { ok: boolean; reason?: string }) | undefined;
}

export interface SandboxedNodeExecutionEnvOptions {
  cwd: string;
  sandbox: ResolvedVerifySandbox;
  writePolicy?: DaemonExecutionWritePolicy | undefined;
  allowNetwork?: boolean | undefined;
  envAllowlist?: readonly string[] | undefined;
}

const isUnderTmp = (target: string): boolean => {
  const resolved = path.resolve(target);
  // Strictly below /tmp: binding /tmp itself would mount the host /tmp over bwrap's private tmpfs.
  return resolved.startsWith("/tmp/");
};

const pickShell = (): string => (fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");

/**
 * `NodeExecutionEnv` whose `exec` always runs with a stripped environment (never `process.env`)
 * and, when an OS sandbox applies, inside bwrap / sandbox-exec with the shard write policy.
 */
export class SandboxedNodeExecutionEnv extends NodeExecutionEnv {
  readonly sandbox: ResolvedVerifySandbox;
  readonly #writePolicy: DaemonExecutionWritePolicy;
  readonly #allowNetwork: boolean;
  readonly #envAllowlist: readonly string[];

  constructor(options: SandboxedNodeExecutionEnvOptions) {
    super({ cwd: options.cwd });
    this.sandbox = options.sandbox;
    this.#writePolicy = options.writePolicy ?? {};
    this.#allowNetwork = options.allowNetwork === true;
    this.#envAllowlist = options.envAllowlist ?? [];
  }

  #buildEnv(extra: Record<string, string> | undefined): Record<string, string> {
    const base = buildVerifyEnv(process.env, {
      allowlist: this.#envAllowlist,
      allowNetwork: this.#allowNetwork,
      sandbox: this.sandbox.applied,
    });
    const allow = new Set(this.#envAllowlist.map((name) => name.toUpperCase()));
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries(base)) {
      if (value !== undefined) merged[key] = value;
    }
    for (const [key, value] of Object.entries(extra ?? {})) {
      if (typeof value !== "string") continue;
      if (SECRET_ENV_NAME_PATTERN.test(key) && !allow.has(key.toUpperCase())) continue;
      merged[key] = value;
    }
    return merged;
  }

  #wrap(command: string | readonly string[], execCwd: string): string[] | undefined {
    const detected = this.sandbox.detected;
    const applied = this.sandbox.applied;
    if (!detected || (applied !== "bwrap" && applied !== "sandbox-exec")) return undefined;

    const readOnly = this.#writePolicy.readOnly === true;
    // Default to the exec cwd only when the policy names no roots; an explicit list is exact.
    const resolvedExec = path.resolve(execCwd);
    const writableRoots = readOnly
      ? []
      : this.#writePolicy.writableRoots === undefined
        ? resolvedExec === "/tmp"
          ? []
          : [execCwd]
        : [
            ...new Set(
              this.#writePolicy.writableRoots
                .map((root) => path.resolve(execCwd, root))
                .filter((root) => fs.existsSync(root)),
            ),
          ];
    const readOnlyBinds = [...resolveWorktreeGitRoBinds(execCwd)];
    // `--tmpfs /tmp` hides a /tmp-resident cwd; keep it visible read-only unless a writable root covers it.
    const cwdCovered = writableRoots.some((root) => execCwd === root || execCwd.startsWith(`${root}${path.sep}`));
    if (isUnderTmp(execCwd) && !cwdCovered) readOnlyBinds.push(execCwd);

    const prefix = buildOsSandboxPrefix({
      backend: detected.backend,
      binary: detected.binary,
      cwd: execCwd,
      writePolicy: {
        readOnly,
        writableRoots,
        shell: "unconfined",
        deniedReadRoots: [
          ...new Set([...(this.#writePolicy.deniedReadRoots ?? []), ...defaultDeniedVerifyReadRoots()]),
        ],
      },
      unshareNet: !this.#allowNetwork,
      readOnlyBinds,
    });
    const [binary, ...prefixArgs] = prefix;
    if (applied === "bwrap") {
      const dirArgs = BWRAP_TMPFS_DIRS.flatMap((dir) => ["--dir", dir]);
      const tmpIdx = prefixArgs.findIndex((arg, idx) => arg === "--tmpfs" && prefixArgs[idx + 1] === "/tmp");
      if (tmpIdx !== -1) {
        prefixArgs.splice(tmpIdx + 2, 0, ...dirArgs);
      } else {
        const dashIdx = prefixArgs.lastIndexOf("--");
        prefixArgs.splice(dashIdx !== -1 ? dashIdx : prefixArgs.length, 0, ...dirArgs);
      }
    }
    const tail = typeof command === "string" ? [pickShell(), "-c", command] : [...command];
    return [binary!, ...prefixArgs, ...tail];
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const execCwd = options?.cwd ? path.resolve(this.cwd, options.cwd) : this.cwd;
    const env = this.#buildEnv(options?.env);
    // sandbox-exec has no --chdir, so cwd always travels through the spawn options.
    const forwarded: ShellExecOptions = { ...options, cwd: execCwd, env, inheritEnv: false };
    const wrapped = this.#wrap(command, execCwd);
    return super.exec(wrapped ?? command, forwarded, context);
  }
}

/**
 * Build the daemon bash `ExecutionEnv`. `off`/undefined keeps the plain Node env; any other mode
 * resolves the OS sandbox now so an explicit unavailable backend fails closed at construction.
 */
export function createDaemonExecutionEnv(options: DaemonExecutionEnvOptions): ExecutionEnv {
  if (options.mode === undefined || options.mode === "off") {
    return new NodeExecutionEnv({ cwd: options.cwd });
  }
  const sandbox = resolveVerifySandbox(options.mode, options.probe ? { probe: options.probe } : {});
  return new SandboxedNodeExecutionEnv({
    cwd: options.cwd,
    sandbox,
    writePolicy: options.writePolicy,
    allowNetwork: options.allowNetwork,
    envAllowlist: options.envAllowlist,
  });
}
