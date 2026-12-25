import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { FabricComponentCatalog } from "../src/components/catalog.js";
import { FabricComponentLoader } from "../src/components/loader.js";
import { FabricComponentSupervisor } from "../src/components/supervisor.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { ComponentsProvider } from "../src/providers/components-provider.js";
import type { FabricInvocationContext, FabricProviderListRequest } from "../src/protocol.js";

const context: FabricInvocationContext = {
  cwd: process.cwd(), signal: undefined, parentToolCallId: "pagination",
  nestedToolCallId: "pagination", extensionContext: {} as ExtensionContext, update() {},
};

const catalog = () => Array.from({ length: 1505 }, (_, index) => ({
  name: `action${index}`, description: "enumerated action", namespace: "all",
  inputSchema: { type: "object" }, risk: "read" as const,
}));

const guest = (registry: ActionRegistry) => {
  const config = structuredClone(DEFAULT_FABRIC_CONFIG);
  config.fullCodeMode = false;
  config.approvals.read = "allow";
  const service = new FabricExecutionService(registry, config);
  let id = 0;
  return async (code: string) => {
    const result = await service.execute({
      code, signal: undefined, parentToolCallId: `discovery-${++id}`,
      context: { cwd: process.cwd(), hasUI: false } as ExtensionContext, onPartial() {},
    });
    expect(result.success, result.error).toBe(true);
    return result.value;
  };
};

describe("discovery enumeration before pagination", () => {
  it.each([1, 1000, 1001, 1505])("discovers and invokes exactly once at position %i", async (position) => {
    const registry = new ActionRegistry();
    const actions = catalog();
    const target = { ...actions.pop()!, name: "quasarnectar" };
    actions.splice(position - 1, 0, target);
    const effects: string[] = [];
    registry.register({
      name: "demo", description: "records",
      async list() { return actions; },
      async describe(name) { return actions.find((action) => action.name === name); },
      async invoke(name) { effects.push(name); return effects.length; },
    });
    const run = guest(registry);
    try {
      expect(await run(`const hits = await searchTools("quasarnectar", {namespace:"demo",limit:1});
        return hits.length ? (await describeTool(hits[0]!.name))?.name : undefined;`)).toBe("demo.quasarnectar");
      expect(effects).toHaveLength(0);
      for (let attempt = 1; attempt <= 5; attempt++) {
        expect(await run(`const hits = await tools.search({query:"quasarnectar",limit:1});
          return hits.length ? tools.call({ref:hits[0]!.ref,args:{}}) : "miss";`)).toBe(attempt);
        expect(effects).toEqual(Array(attempt).fill(target.name));
      }
    } finally { await registry.close(); }
  }, 30_000);

  it("filters hidden actions before top-k and enumerates once per compatibility search", async () => {
    const registry = new ActionRegistry();
    const actions = catalog().slice(0, 110).map(action => ({ ...action, description: "quasarnectar" }));
    const reader = { ...actions[0]!, name: "reader", namespace: "reports" };
    actions.push(reader);
    let lists = 0;
    for (const [name, descriptors] of [
      ["extensions", [{ ...reader, name: "quasarnectar" }]], ["demo", actions],
    ] as const) {
      registry.register({
        name, description: "records",
        async list() { if (name === "demo") lists++; return [...descriptors]; },
        async describe(key) { return descriptors.find(action => action.name === key); },
        async invoke() {},
      });
    }
    const run = guest(registry);
    try {
      await run("return 1;");
      const before = lists;
      const found = await run('return searchTools("quasarnectar", {namespace:"reports",limit:1});');
      expect.soft(lists - before).toBe(1);
      expect.soft(found).toEqual([{ name: "demo.reader", description: "quasarnectar" }]);
      expect(await run('return (await tools.search({query:"quasarnectar",limit:1})).map(t => t.provider);'))
        .toEqual(["demo"]);
    } finally { await registry.close(); }
  });

  it("does not pass the user page limit or a hidden 1000 cap to providers", async () => {
    const registry = new ActionRegistry();
    const requests: FabricProviderListRequest[] = [];
    const descriptors = catalog();
    registry.register({
      name: "demo", description: "Limit-aware provider",
      async list(request) {
        requests.push(request);
        return request.limit === undefined ? descriptors : descriptors.slice(0, request.limit);
      },
      async describe(name) { return descriptors.find((descriptor) => descriptor.name === name); },
      async invoke() {},
    });
    try {
      const page = await registry.listDetailed({ provider: "demo", limit: 1 }, context);
      expect(page).toMatchObject({ total: 1505, truncated: true });
      expect(page.actions).toHaveLength(1);
      expect(requests).toEqual([{ namespace: undefined, query: undefined }]);
      const capped = await registry.listDetailed({ provider: "demo", limit: 5000 }, context);
      expect(capped.actions).toHaveLength(1000);
      expect(capped).toMatchObject({ total: 1505, truncated: true });
      const filtered = await registry.listDetailed({ provider: "demo", limit: 1 }, context,
        (action) => Number(action.name.slice("action".length)) >= 1500);
      expect(filtered).toMatchObject({ total: 5, truncated: true });
      expect(filtered.actions[0]?.name).toBe("action1500");
    } finally {
      await registry.close(new Set(["demo"]));
    }
  });

  it("reports honest totals for the real ComponentsProvider with limit 1", async () => {
    const registry = new ActionRegistry();
    const loader = new FabricComponentLoader(new FabricComponentCatalog(), new FabricComponentSupervisor(registry, {
      invocationContext: () => context,
    }));
    const provider = new ComponentsProvider(loader);
    registry.register(provider);
    const config = structuredClone(DEFAULT_FABRIC_CONFIG);
    config.fullCodeMode = false;
    config.approvals.read = "allow";
    const service = new FabricExecutionService(registry, config);
    try {
      const all = await provider.list({}, context);
      expect(all.length).toBeGreaterThan(1);
      expect(await provider.list({ limit: 1 }, context)).toHaveLength(1);
      const result = await service.execute({
        code: 'return tools.list({provider:"components",limit:1,envelope:true});',
        signal: undefined, parentToolCallId: "pagination",
        context: { cwd: process.cwd(), hasUI: false } as ExtensionContext, onPartial() {},
      });
      expect(result.success, result.error).toBe(true);
      expect(result.value).toMatchObject({
        kind: "pi-fabric.action-list", total: all.length, truncated: true, limit: 1,
        actions: [expect.objectContaining({ provider: "components" })],
      });
      const matching = await registry.listDetailed({ provider: "components", query: "lifecycle", limit: 1 }, context);
      expect(matching.total).toBe(all.filter((action) => `${action.name} ${action.description}`.includes("lifecycle")).length);
    } finally {
      await loader.close();
      await registry.close(new Set(["components"]));
    }
  });
});
