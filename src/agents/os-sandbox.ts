import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FabricWritePolicy } from "./write-guard.js";

export type OsSandboxBackend = "bwrap" | "sandbox-exec";
export type OsSandboxMode = "off" | "auto" | OsSandboxBackend;

export interface DetectedOsSandbox {
  backend: OsSandboxBackend;
  binary: string;
}

const isExecutable = (candidate: string): boolean => {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

const findBinary = (names: string[], extraPaths: string[]): string | undefined => {
  const candidates: string[] = [...extraPaths];
  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) candidates.push(path.join(dir, name));
  }
  return candidates.find(isExecutable);
};

export const detectOsSandbox = (
  mode: OsSandboxMode,
  platform: NodeJS.Platform = process.platform,
): DetectedOsSandbox | undefined => {
  if (mode === "off") return undefined;
  const wantBwrap = mode === "bwrap" || (mode === "auto" && platform === "linux");
  const wantSeatbelt = mode === "sandbox-exec" || (mode === "auto" && platform === "darwin");

  if (wantBwrap) {
    if (platform !== "linux" && mode === "bwrap") {
      throw new Error(`agents.osSandbox "bwrap" is only supported on Linux (current platform: ${platform})`);
    }
    const binary = findBinary(["bwrap"], ["/usr/bin/bwrap", "/bin/bwrap"]);
    if (binary) return { backend: "bwrap", binary };
    if (mode === "bwrap") {
      throw new Error('agents.osSandbox is "bwrap" but the bwrap binary was not found on this host');
    }
  }

  if (wantSeatbelt) {
    if (platform !== "darwin" && mode === "sandbox-exec") {
      throw new Error(`agents.osSandbox "sandbox-exec" is only supported on macOS (current platform: ${platform})`);
    }
    const binary = findBinary(["sandbox-exec"], ["/usr/bin/sandbox-exec"]);
    if (binary) return { backend: "sandbox-exec", binary };
    if (mode === "sandbox-exec") {
      throw new Error('agents.osSandbox is "sandbox-exec" but /usr/bin/sandbox-exec was not found');
    }
  }

  if (mode !== "auto") {
    throw new Error(`Unsupported agents.osSandbox mode: ${String(mode)}`);
  }
  return undefined;
};

const sbplString = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

export const buildOsSandboxPrefix = (input: {
  backend: OsSandboxBackend;
  binary: string;
  cwd: string;
  runDirectory?: string | undefined;
  writePolicy: FabricWritePolicy;
  unshareNet?: boolean | undefined;
  readOnlyBinds?: readonly string[] | undefined;
}): string[] => {
  const deniedReads = input.writePolicy.deniedReadRoots ?? [];
  if (input.backend === "bwrap") {
    const argv: string[] = [
      input.binary,
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--die-with-parent",
    ];
    if (input.unshareNet === true) {
      argv.push("--unshare-net");
    }
    if (input.runDirectory) {
      argv.push("--bind", input.runDirectory, input.runDirectory);
    }
    // Emit mounts parents-first: a later mount on an ancestor path would otherwise hide an earlier
    // child mount (e.g. a read-only cwd bind covering a writable sub-root). Ties keep writable
    // before read-only so a read-only bind of the same path still wins.
    // Normalize first so "." / ".." segments cannot skew the depth ordering below.
    const normalizeMount = (target: string): string => {
      const normalized = path.posix.normalize(target);
      return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
    };
    const mounts: Array<{ flag: "--bind" | "--ro-bind"; target: string }> = [];
    if (!input.writePolicy.readOnly) {
      for (const root of input.writePolicy.writableRoots) mounts.push({ flag: "--bind", target: normalizeMount(root) });
    }
    for (const roBind of new Set(input.readOnlyBinds ?? [])) {
      if (!roBind) continue;
      try {
        fs.statSync(roBind);
        mounts.push({ flag: "--ro-bind", target: normalizeMount(roBind) });
      } catch {
        // Non-existent path cannot be bound; skip.
      }
    }
    const depth = (target: string): number => target.split("/").filter(Boolean).length;
    mounts.sort((a, b) => depth(a.target) - depth(b.target));
    for (const mount of mounts) argv.push(mount.flag, mount.target, mount.target);
    for (const denied of deniedReads) {
      try {
        const stat = fs.statSync(denied);
        if (stat.isDirectory()) {
          argv.push("--tmpfs", denied);
        } else {
          argv.push("--ro-bind", "/dev/null", denied);
        }
      } catch {
        // Non-existent path cannot be read inside the namespace; skip mount.
      }
    }
    argv.push("--chdir", input.cwd, "--");
    return argv;
  }

  const writable = [
    ...(input.runDirectory ? [input.runDirectory] : []),
    os.tmpdir(),
    ...(input.writePolicy.readOnly ? [] : input.writePolicy.writableRoots),
  ];
  const uniqueWritable = [...new Set(writable)];
  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero"))',
    ...uniqueWritable.map((root) => `(allow file-write* (subpath ${sbplString(root)}))`),
    ...deniedReads.map((root) => `(deny file-read* (subpath ${sbplString(root)}))`),
    ...(input.unshareNet === true ? ["(deny network*)"] : []),
  ];
  return [input.binary, "-p", lines.join(" ")];
};
