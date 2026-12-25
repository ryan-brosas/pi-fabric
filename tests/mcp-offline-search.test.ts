import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeFabricConfig, type FabricMcpConfig } from "../src/config.js";
import { scoreActionSearchCorpus } from "../src/core/action-registry.js";
import type { FabricInvocationContext } from "../src/protocol.js";
import {
  MCP_DESCRIPTOR_CACHE_VERSION,
  McpDescriptorCacheStore,
  statConfigLayers,
} from "../src/providers/mcp-descriptor-cache.js";
import { McpProvider } from "../src/providers/mcp-provider.js";

const { createRuntime, close } = vi.hoisted(() => ({
  createRuntime: vi.fn(),
  close: vi.fn(async () => {}),
}));
vi.mock("mcporter", () => ({ createRuntime }));

const invocation: FabricInvocationContext = {
  cwd: process.cwd(),
  signal: undefined,
  parentToolCallId: "outer",
  nestedToolCallId: "inner",
  extensionContext: {} as ExtensionContext,
  update() {},
};

const mcpConfig = (configPath: string): FabricMcpConfig => normalizeFabricConfig({
  mcp: {
    enabled: true,
    configPath,
    disableOAuth: true,
    allowDynamicServers: true,
    callTimeoutMs: 1_000,
    cache: { enabled: true, revalidate: "off", revalidateBudgetMs: 1_000 },
  },
}).mcp;

describe("corpus BM25 action search and offline MCP discovery", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    createRuntime.mockReset();
    close.mockReset();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scores current names, namespaces and schema fields after a descriptor is reused", () => {
    const inputSchema = { type: "object", properties: { oldfield: {} } as Record<string, object> };
    const action = { name: "oldname", ref: "demo.oldname", provider: "demo", namespace: "oldspace",
      description: "original", inputSchema };
    const score = (query: string) => scoreActionSearchCorpus(query, [action])[0]!.score;
    expect(score("oldfield")).toBeGreaterThan(0);
    inputSchema.properties = { newfield: {} };
    expect(score("oldfield")).toBe(0);
    expect(score("newfield")).toBeGreaterThan(0);
    action.namespace = "newspace";
    expect(score("oldspace")).toBe(0);
    Object.assign(action, { name: "newname", ref: "demo.newname" });
    expect(score("oldname")).toBe(0);
    expect(score("newname")).toBeGreaterThan(0);
  });

  it("ranks rare domain terms higher than ubiquitous verbs via corpus IDF", () => {
    const common = {
      name: "list",
      description: "List records from storage",
      provider: "store",
      inputSchema: { type: "object", properties: {} },
    };
    const corpus = [
      { ...common, ref: "store.list_alpha" },
      { ...common, ref: "store.list_beta" },
      { ...common, ref: "store.list_gamma" },
      { ...common, ref: "store.list_delta" },
      {
        ref: "billing.invoice_export",
        name: "invoice_export",
        description: "List webhook events and invoice ledger entries",
        provider: "billing",
        inputSchema: { type: "object", properties: { cursor: { type: "string" } } },
      },
      {
        ref: "crm.contacts",
        name: "contacts",
        description: "List customer contacts",
        provider: "crm",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    const ranked = scoreActionSearchCorpus("list invoice", corpus)
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    expect(ranked[0]!.action.ref).toBe("billing.invoice_export");
  });

  it("searches cached MCP tools offline via mcp.$search without creating mcporter runtime", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-mcp-offline-"));
    tempDirs.push(dir);
    const configPath = path.join(dir, "mcporter.json");
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {}, imports: [] }));
    const store = new McpDescriptorCacheStore(path.join(dir, "cache.json"));
    await store.save({
      version: MCP_DESCRIPTOR_CACHE_VERSION,
      layers: await statConfigLayers(dir, configPath),
      updatedAt: new Date().toISOString(),
      servers: {
        github: {
          definitionHash: "h1",
          transport: "stdio",
          description: "GitHub API",
          fetchedAt: new Date().toISOString(),
          stale: false,
          tools: [
            { name: "list_issues", description: "List pull requests and repository issues", inputSchema: { type: "object" } },
            { name: "create_gist", description: "Create a code gist", inputSchema: { type: "object" } },
          ],
        },
        linear: {
          definitionHash: "h2",
          transport: "http",
          description: "Linear workspace",
          fetchedAt: new Date().toISOString(),
          stale: true,
          tools: [
            { name: "list_cycles", description: "List team sprint cycles", inputSchema: { type: "object" } },
          ],
        },
      },
    });

    const provider = new McpProvider(dir, mcpConfig(configPath), { cache: store });
    const searchResult = await provider.invoke(
      "$search",
      { query: "repository gist", server: "github", limit: 5 },
      invocation,
    ) as {
      query: string;
      total: number;
      offline: boolean;
      staleServers: string[];
      matches: Array<{ ref: string; server: string; tool: string; score: number }>;
    };

    expect(createRuntime).not.toHaveBeenCalled();
    expect(searchResult.offline).toBe(true);
    expect(searchResult.staleServers).toEqual(["linear"]);
    expect(searchResult.matches[0]).toMatchObject({
      ref: "mcp.github.create_gist",
      server: "github",
      tool: "create_gist",
    });

    const listAll = await provider.invoke(
      "$search",
      { query: "sprint cycles" },
      invocation,
    ) as { matches: Array<{ ref: string }> };
    expect(listAll.matches.map((m) => m.ref)).toEqual(["mcp.linear.list_cycles"]);
    expect(createRuntime).not.toHaveBeenCalled();
    await provider.close();
  });

  it("keeps mcp.$servers({}) compact and attaches compact toolSummaries only when requested", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-mcp-servers-"));
    tempDirs.push(dir);
    const configPath = path.join(dir, "mcporter.json");
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {}, imports: [] }));
    const store = new McpDescriptorCacheStore(path.join(dir, "cache.json"));
    await store.save({
      version: MCP_DESCRIPTOR_CACHE_VERSION,
      layers: await statConfigLayers(dir, configPath),
      updatedAt: new Date().toISOString(),
      servers: {
        docs: {
          definitionHash: "h1",
          transport: "stdio",
          description: "Documentation search",
          fetchedAt: new Date().toISOString(),
          stale: false,
          tools: [
            { name: "search_guides", description: "Search developer guides", inputSchema: { type: "object" } },
            { name: "get_changelog", description: "Read release changelog", inputSchema: { type: "object" } },
          ],
        },
      },
    });
    createRuntime.mockResolvedValue({
      listServers: () => ["docs"],
      getDefinition: () => ({ name: "docs", description: "Documentation search", command: { kind: "stdio" } }),
      getDefinitions: () => [{ name: "docs", description: "Documentation search", command: { kind: "stdio" } }],
      close,
    });

    const provider = new McpProvider(dir, mcpConfig(configPath), { cache: store });
    const basic = await provider.invoke("$servers", {}, invocation) as Array<Record<string, unknown>>;
    expect(basic).toHaveLength(1);
    expect(basic[0]).not.toHaveProperty("toolSummaries");

    const filtered = await provider.invoke("$servers", { includeTools: true, query: "changelog" }, invocation) as Array<{
      name: string;
      toolSummaries?: Array<{ name: string; description: string }>;
    }>;
    expect(filtered[0]!.toolSummaries).toEqual([
      { name: "get_changelog", description: "Read release changelog" },
    ]);
    await provider.close();
  });
});
