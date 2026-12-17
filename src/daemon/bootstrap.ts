#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";
import { explainMissingInstall } from "../worker/missing-install.js";

const parseArg = (argv: string[], flag: string): string | undefined => {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
};

try {
  if (process.versions.bun) {
    // Keep Node 24+ peer-resolution hooks isolated in a real Node process.
    const child = spawn("node", [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", (error) => reject(new Error(`Shared pi-fabric daemon requires Node.js 24+ on PATH: ${error.message}`, { cause: error })));
      child.once("exit", (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
    });
    process.exitCode = code;
  } else {
    installWorkerSdkHooks(import.meta.url);
    const argv = process.argv.slice(2);
    const agentDir = parseArg(argv, "--agent-dir");
    const runtimeDir = parseArg(argv, "--runtime-dir");
    const stateDir = parseArg(argv, "--state-dir");
    const buildHash = parseArg(argv, "--build-hash");
    const maxShardsRaw = parseArg(argv, "--max-shards");
    const idleExitRaw = parseArg(argv, "--idle-exit-ms");
    const contextRetentionRaw = parseArg(argv, "--context-retention-ms");
    const documentRetentionRaw = parseArg(argv, "--document-retention-ms");
    const bridgePiExtensionsRaw = parseArg(argv, "--bridge-pi-extensions");
    const bridgePiExtensions =
      bridgePiExtensionsRaw === "true" ? true : bridgePiExtensionsRaw === "false" ? false : undefined;
    const desktopNotifyIdx = argv.indexOf("--desktop-notifications");
    let desktopNotifications: boolean | undefined;
    if (desktopNotifyIdx >= 0) {
      const rawDesktopNotify = argv[desktopNotifyIdx + 1];
      if (rawDesktopNotify === "true") desktopNotifications = true;
      else if (rawDesktopNotify === "false") desktopNotifications = false;
      else if (!rawDesktopNotify || rawDesktopNotify.startsWith("-")) desktopNotifications = true;
      else throw new Error(`Invalid --desktop-notifications value: ${rawDesktopNotify} (expected true or false)`);
    }
    const factoryMaxConcurrentRaw = parseArg(argv, "--factory-max-concurrent");
    const maxConcurrentAgentsRaw = parseArg(argv, "--max-concurrent-agents");
    const maxAgentDepthRaw = parseArg(argv, "--max-agent-depth");
    const budgetUsdRaw = parseArg(argv, "--budget-usd");

    const { FabricDaemonServer } = await import("./server.js");
    let server: Awaited<ReturnType<typeof FabricDaemonServer.start>> | undefined;
    let reloadExiting = false;
    const shutdown = () => {
      if (reloadExiting) return;
      void (server ? server.close() : Promise.resolve()).finally(() => process.exit(0));
    };
    process.on("uncaughtException", (error) => {
      process.stderr.write(
        `[pi-fabric daemon] uncaughtException: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
      );
      if (server) {
        const forceExit = setTimeout(() => process.exit(1), 5_000);
        forceExit.unref();
        void server.close().finally(() => {
          clearTimeout(forceExit);
          process.exit(1);
        });
      } else {
        process.exit(1);
      }
    });
    process.on("unhandledRejection", (reason) => {
      process.stderr.write(
        `[pi-fabric daemon] unhandledRejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}\n`,
      );
    });
    server = await FabricDaemonServer.start({
      ...(agentDir ? { agentDir } : {}),
      ...(runtimeDir ? { runtimeDir } : {}),
      ...(stateDir ? { stateDir } : {}),
      ...(buildHash ? { buildHash } : {}),
      ...(maxShardsRaw ? { maxShards: Number.parseInt(maxShardsRaw, 10) } : {}),
      ...(idleExitRaw ? { idleExitMs: Number.parseInt(idleExitRaw, 10) } : {}),
      ...(contextRetentionRaw ? { contextRetentionMs: Number.parseInt(contextRetentionRaw, 10) } : {}),
      ...(documentRetentionRaw ? { documentRetentionMs: Number.parseInt(documentRetentionRaw, 10) } : {}),
      ...(bridgePiExtensions !== undefined ? { bridgePiExtensions } : {}),
      ...(desktopNotifications !== undefined ? { desktopNotifications } : {}),
      ...(factoryMaxConcurrentRaw ? { factoryMaxConcurrent: Number.parseInt(factoryMaxConcurrentRaw, 10) } : {}),
      ...(maxConcurrentAgentsRaw ? { maxConcurrentAgents: Number.parseInt(maxConcurrentAgentsRaw, 10) } : {}),
      ...(maxAgentDepthRaw ? { maxAgentDepth: Number.parseInt(maxAgentDepthRaw, 10) } : {}),
      ...(budgetUsdRaw ? { budgetUsd: Number.parseFloat(budgetUsdRaw) } : {}),
      onReloadRequested: (code) => {
        reloadExiting = true;
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        process.off("SIGHUP", shutdown);
        process.exit(code);
      },
    });

    if (!reloadExiting) {
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      process.once("SIGHUP", shutdown);
    }
  }
} catch (caught) {
  const error = explainMissingInstall(caught, import.meta.url);
  process.stderr.write(`pi-fabric daemon failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
}
