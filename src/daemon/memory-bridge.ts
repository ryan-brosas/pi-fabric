// Daemon-only bridge exposing Fabric memory (recall/observe/observations) to durable programs
// Not reachable from dist/extension.js.
import path from "node:path";
import { DEFAULT_FABRIC_CONFIG } from "../config.js";
import { FabricMetaDoc, readFabricMeta } from "./policy-extension.js";
import { FabricDurableRefusal, type FabricDurableActionEntry, type FabricDurableProvider } from "../durable-extension.js";
import type { FabricInvocationContext } from "../protocol.js";
import type { MemoryProvider } from "../providers/memory-provider.js";

const MAX_MEMORY_PROVIDER_INSTANCES = 8;
const REPEATABLE_ACTIONS = ["recall", "expand", "outline", "sessions", "observations"] as const;
const ALL_ACTIONS = [...REPEATABLE_ACTIONS, "observe"] as const;

export interface DaemonMemoryProviderOptions {
  agentDir: string;
  defaultCwd: string;
}

/** Resolve the repo root observations/memory attach to: worktree agents use the real project root. */
export const resolveMemoryCwd = (
  meta: { projectRoot?: string; cwd?: string } | undefined,
  defaultCwd: string,
): string => meta?.projectRoot || meta?.cwd || defaultCwd;

/** Durable `memory.*` provider bound per (projectRoot, sessionId); provider instances are cached with a small cap. */
export function createDaemonMemoryProvider(options: DaemonMemoryProviderOptions): FabricDurableProvider {
  const instances = new Map<string, Promise<MemoryProvider>>();

  const getProvider = (cwd: string, sessionId: string | undefined): Promise<MemoryProvider> => {
    const key = `${path.resolve(cwd)}\0${sessionId ?? ""}`;
    const existing = instances.get(key);
    if (existing) {
      instances.delete(key);
      instances.set(key, existing);
      return existing;
    }
    const created = (async () => {
      const { MemoryProvider: Provider } = await import("../providers/memory-provider.js");
      return new Provider({
        agentDir: options.agentDir,
        cwd,
        config: DEFAULT_FABRIC_CONFIG.memory,
        ...(sessionId ? { sessionId } : {}),
      });
    })();
    created.catch(() => {
      if (instances.get(key) === created) instances.delete(key);
    });
    instances.set(key, created);
    while (instances.size > MAX_MEMORY_PROVIDER_INSTANCES) {
      const oldest = instances.keys().next().value;
      if (oldest === undefined) break;
      instances.delete(oldest);
    }
    return created;
  };

  const actions: Record<string, FabricDurableActionEntry> = {};
  for (const action of ALL_ACTIONS) {
    actions[action] = {
      repeatable: (REPEATABLE_ACTIONS as readonly string[]).includes(action),
      run: async (args, { api, context }) => {
        const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
        if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
        const cwd = resolveMemoryCwd(meta, options.defaultCwd);
        const provider = await getProvider(cwd, meta.externalId || String(api.conversationId));
        const invocation = {
          cwd,
          signal: context.abortSignal,
          parentToolCallId: "daemon-memory",
          nestedToolCallId: action,
          extensionContext: {} as FabricInvocationContext["extensionContext"],
          ...(meta.scope ? { scope: meta.scope } : {}),
          update: () => undefined,
        } satisfies FabricInvocationContext;
        try {
          const prepared = provider.prepareArguments(action, { ...args });
          return await provider.invoke(action, prepared, invocation);
        } catch (error) {
          throw new FabricDurableRefusal(error instanceof Error ? error.message : String(error));
        }
      },
    };
  }

  return {
    description: "Cross-session memory (recall, expand, outline, sessions) and project observations (observe, observations)",
    actions,
  };
}
