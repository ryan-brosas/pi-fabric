#!/usr/bin/env node
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";
import type { FabricModelAliases } from "../core/model-aliases.js";
import { explainMissingInstall } from "../worker/missing-install.js";

const parseArg = (argv: string[], flag: string): string | undefined => {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
};

const parseBoolArg = (argv: string[], flag: string): boolean | undefined => {
  const raw = parseArg(argv, flag);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return undefined;
};

const parseMultiArg = (argv: string[], flag: string): string[] => {
  const values: string[] = [];
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === flag && argv[i + 1]) values.push(argv[i + 1]!);
  }
  return values;
};

try {
  installWorkerSdkHooks(import.meta.url);
  const argv = process.argv.slice(2);
  const shardId = Number.parseInt(parseArg(argv, "--shard-id") ?? "0", 10);
  const dbPath = parseArg(argv, "--db-path");
  const agentDir = parseArg(argv, "--agent-dir");
  const defaultCwd = parseArg(argv, "--cwd");
  const contextRetentionRaw = parseArg(argv, "--context-retention-ms");
  const documentRetentionRaw = parseArg(argv, "--document-retention-ms");
  const bridgePiExtensions = parseBoolArg(argv, "--bridge-pi-extensions");
  const loadPiExtensions = parseBoolArg(argv, "--load-pi-extensions");
  const piExtensionPaths = parseMultiArg(argv, "--pi-extension-path");
  const durableExtensionPaths = parseMultiArg(argv, "--durable-extension-path");
  if (!dbPath || !agentDir) {
    throw new Error("shard-bootstrap requires --db-path and --agent-dir");
  }
  const {
    runShardWorker,
    SHARD_BASH_SANDBOX_FLAG,
    SHARD_DEFAULT_HASHLINE_FLAG,
    SHARD_MODEL_ALIASES_FLAG,
  } = await import("./shard-worker.js");
  const bashSandboxRaw = parseArg(argv, SHARD_BASH_SANDBOX_FLAG);
  const bashSandbox =
    bashSandboxRaw === "off" || bashSandboxRaw === "auto" || bashSandboxRaw === "bwrap" || bashSandboxRaw === "sandbox-exec"
      ? bashSandboxRaw
      : undefined;
  if (bashSandboxRaw !== undefined && bashSandbox === undefined) {
    throw new Error(`Invalid ${SHARD_BASH_SANDBOX_FLAG} value: ${bashSandboxRaw}`);
  }
  const defaultHashline = parseBoolArg(argv, SHARD_DEFAULT_HASHLINE_FLAG);
  const modelAliasesRaw = parseArg(argv, SHARD_MODEL_ALIASES_FLAG);
  let modelAliases: FabricModelAliases | undefined;
  if (modelAliasesRaw) {
    const parsed: unknown = JSON.parse(modelAliasesRaw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${SHARD_MODEL_ALIASES_FLAG} must be a JSON object`);
    }
    modelAliases = parsed as FabricModelAliases;
  }
  await runShardWorker({
    shardId: Number.isFinite(shardId) ? shardId : 0,
    dbPath,
    agentDir,
    ...(defaultCwd ? { defaultCwd } : {}),
    ...(contextRetentionRaw ? { contextRetentionMs: Number.parseInt(contextRetentionRaw, 10) } : {}),
    ...(documentRetentionRaw ? { documentRetentionMs: Number.parseInt(documentRetentionRaw, 10) } : {}),
    ...(bridgePiExtensions !== undefined ? { bridgePiExtensions } : {}),
    ...(loadPiExtensions !== undefined ? { loadPiExtensions } : {}),
    ...(piExtensionPaths.length > 0 ? { piExtensionPaths } : {}),
    ...(durableExtensionPaths.length > 0 ? { durableExtensionPaths } : {}),
    ...(bashSandbox !== undefined ? { bashSandbox } : {}),
    ...(defaultHashline !== undefined ? { defaultHashline } : {}),
    ...(modelAliases !== undefined ? { modelAliases } : {}),
  });
} catch (caught) {
  const error = explainMissingInstall(caught, import.meta.url);
  process.stderr.write(`pi-fabric shard worker failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
}
