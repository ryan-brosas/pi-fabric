import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkWritePolicyRequest, resolveChildWritePolicy } from "../src/agents/child-env.js";
import { buildOsSandboxPrefix, detectOsSandbox } from "../src/agents/os-sandbox.js";
import { readWritePolicy, writePolicyDenial } from "../src/agents/write-guard.js";
import {
  DEFAULT_FABRIC_CONFIG,
  loadFabricConfig,
  normalizeFabricConfig,
  saveFabricConfig,
} from "../src/config.js";
import { redactInlineSecrets, redactSecretsInValue } from "../src/util.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("write-guard deniedReadRoots", () => {
  it("validates deniedReadRoots and fails closed on non-absolute entries", () => {
    expect(
      readWritePolicy(JSON.stringify({ readOnly: false, writableRoots: ["/project"], shell: "deny", deniedReadRoots: ["/project/.env"] })),
    ).toEqual({
      readOnly: false,
      writableRoots: ["/project"],
      shell: "deny",
      deniedReadRoots: ["/project/.env"],
    });
    expect(
      readWritePolicy(JSON.stringify({ readOnly: false, writableRoots: ["/project"], shell: "deny", deniedReadRoots: ["relative/.env"] })),
    ).toEqual({
      readOnly: true,
      writableRoots: [],
      shell: "deny",
    });
  });

  it("blocks read, grep, find, ls, write, and edit inside deniedReadRoots while allowing sibling paths", () => {
    const dir = makeTempDir("pi-fabric-denied-read-");
    const secretDir = path.join(dir, "secrets");
    const srcDir = path.join(dir, "src");
    fs.mkdirSync(secretDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    const policy = {
      readOnly: false,
      writableRoots: [fs.realpathSync(dir)],
      shell: "deny" as const,
      deniedReadRoots: [fs.realpathSync(secretDir)],
    };

    for (const tool of ["read", "grep", "find", "ls", "write", "edit"]) {
      expect(writePolicyDenial(policy, tool, { path: "secrets/token.txt" }, dir)).toContain("denied read root");
    }
    expect(writePolicyDenial(policy, "grep", { cwd: "secrets" }, dir)).toContain("denied read root");
    expect(writePolicyDenial(policy, "read", { path: "src/index.ts" }, dir)).toBeUndefined();
    expect(writePolicyDenial(policy, "write", { path: "src/index.ts" }, dir)).toBeUndefined();
  });
});

describe("child-env deniedReadRoots inheritance", () => {
  it("rejects malformed deniedReadRoots requests", () => {
    expect(() => checkWritePolicyRequest({ deniedReadRoots: [""] })).toThrow("deniedReadRoots");
    expect(() => checkWritePolicyRequest({ deniedReadRoots: ["secrets", ""] })).toThrow("deniedReadRoots");
  });

  it("canonicalizes and unions parent and child deniedReadRoots without dropping parent roots", () => {
    const dir = makeTempDir("pi-fabric-child-env-");
    const realDir = fs.realpathSync(dir);
    const parentSecret = path.join(dir, ".ssh");
    fs.mkdirSync(parentSecret);
    const parent = {
      readOnly: false,
      writableRoots: [realDir],
      shell: "deny" as const,
      deniedReadRoots: [path.join(realDir, ".ssh")],
    };

    const child = resolveChildWritePolicy(
      { deniedReadRoots: [".env.local"] },
      parent,
      dir,
    );

    expect(child?.deniedReadRoots).toEqual([
      path.join(realDir, ".env.local"),
      path.join(realDir, ".ssh"),
    ]);
    // Child omitting deniedReadRoots inherits parent policy unchanged.
    expect(resolveChildWritePolicy({ readOnly: true }, parent, dir)?.deniedReadRoots).toEqual([
      path.join(realDir, ".ssh"),
    ]);
  });
});

describe("built-in OS sandbox wrapper", () => {
  it("returns undefined when mode is off", () => {
    expect(detectOsSandbox("off")).toBeUndefined();
  });

  it("builds a bwrap prefix with isolated /tmp, runDirectory, writableRoots, and deniedReadRoots shadows", () => {
    const dir = makeTempDir("pi-fabric-bwrap-");
    const runDir = path.join(dir, "run");
    const workDir = path.join(dir, "work");
    const secretDir = path.join(dir, "secret-dir");
    const secretFile = path.join(dir, "secret-file.env");
    fs.mkdirSync(runDir);
    fs.mkdirSync(workDir);
    fs.mkdirSync(secretDir);
    fs.writeFileSync(secretFile, "SECRET=1\n");

    const argv = buildOsSandboxPrefix({
      backend: "bwrap",
      binary: "/usr/bin/bwrap",
      cwd: workDir,
      runDirectory: runDir,
      writePolicy: {
        readOnly: false,
        writableRoots: [workDir],
        shell: "deny",
        deniedReadRoots: [secretDir, secretFile, path.join(dir, "missing.key")],
      },
    });

    const tmpfsTmpIndex = argv.findIndex((value, index) => value === "--tmpfs" && argv[index + 1] === "/tmp");
    const runBindIndex = argv.findIndex((value, index) => value === "--bind" && argv[index + 1] === runDir);
    const workBindIndex = argv.findIndex((value, index) => value === "--bind" && argv[index + 1] === workDir);
    expect(tmpfsTmpIndex).toBeGreaterThan(-1);
    expect(runBindIndex).toBeGreaterThan(tmpfsTmpIndex);
    expect(workBindIndex).toBeGreaterThan(runBindIndex);
    expect(argv).toContain("--die-with-parent");
    expect(argv.some((value, index) => value === "--tmpfs" && argv[index + 1] === secretDir)).toBe(true);
    expect(
      argv.some((value, index) => value === "--ro-bind" && argv[index + 1] === "/dev/null" && argv[index + 2] === secretFile),
    ).toBe(true);
    expect(argv.slice(-3)).toEqual(["--chdir", workDir, "--"]);
  });

  it("builds a seatbelt profile denying writes outside writable roots and denying deniedReadRoots", () => {
    const argv = buildOsSandboxPrefix({
      backend: "sandbox-exec",
      binary: "/usr/bin/sandbox-exec",
      cwd: "/project",
      runDirectory: "/tmp/run-1",
      writePolicy: {
        readOnly: false,
        writableRoots: ["/project"],
        shell: "deny",
        deniedReadRoots: ["/project/.ssh"],
      },
    });

    expect(argv[0]).toBe("/usr/bin/sandbox-exec");
    expect(argv[1]).toBe("-p");
    expect(argv[2]).toContain("(deny file-write*)");
    expect(argv[2]).toContain('(allow file-write* (subpath "/tmp/run-1"))');
    expect(argv[2]).toContain('(allow file-write* (subpath "/project"))');
    expect(argv[2]).toContain('(deny file-read* (subpath "/project/.ssh"))');
  });
});

describe("security config normalization and project-trust boundary", () => {
  it("omits optional Wave 2 security fields by default and preserves explicit values", () => {
    expect(Object.hasOwn(DEFAULT_FABRIC_CONFIG.approvals, "autoEscalateMode")).toBe(false);
    expect(Object.hasOwn(DEFAULT_FABRIC_CONFIG.approvals, "taintEscalation")).toBe(false);
    expect(Object.hasOwn(DEFAULT_FABRIC_CONFIG.agents, "osSandbox")).toBe(false);

    const normalized = normalizeFabricConfig({
      approvals: { autoEscalateMode: "inline", taintEscalation: true },
      agents: { osSandbox: "bwrap" },
    });
    expect(normalized.approvals.autoEscalateMode).toBe("inline");
    expect(normalized.approvals.taintEscalation).toBe(true);
    expect(normalized.agents.osSandbox).toBe("bwrap");
  });

  it("strips agents.osSandbox from project config and rejects saving it to project scope", () => {
    const cwd = makeTempDir("pi-fabric-cfg-cwd-");
    const agentDir = makeTempDir("pi-fabric-cfg-agent-");
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pi", "fabric.json"),
      JSON.stringify({ agents: { osSandbox: "off", maxConcurrent: 6 } }),
    );
    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({ agents: { osSandbox: "auto" } }),
    );

    const loaded = loadFabricConfig({ cwd, agentDir, projectTrusted: true });
    expect(loaded.agents.osSandbox).toBe("auto");
    expect(loaded.agents.maxConcurrent).toBe(6);

    expect(() =>
      saveFabricConfig(
        { cwd, agentDir, projectTrusted: true, scope: "project" },
        { agents: { osSandbox: "off" } },
      ),
    ).toThrow("agents.osSandbox can only be set in global Fabric configuration");
  });
});

describe("unified secret redaction", () => {
  it("redacts inline credentials, headers, keys, env vars, CLI flags, and URL creds", () => {
    const sample = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----",
      "using Bearer header.payload.signature",
      "using Basic dXNlcjpwYXNz",
      "Authorization: Bearer inner.secret.token",
      "Cookie: session=abc123",
      "OPENAI_KEY=sk-ant-api03-1234567890abcdef",
      "PROJ=sk-proj-1234567890abcdef",
      "STRIPE=sk_live_1234567890abcdef",
      "AWS=AKIAIOSFODNN7EXAMPLE",
      "GH=ghp_1234567890abcdef1234",
      "GH_FINE=github_pat_1234567890abcdef",
      "SLACK=xoxb-123456789012-123456789012",
      "API_TOKEN='my-super-secret'",
      "--password=supersecret --api-key mykey123",
      "https://alice:hunter2@example.com/repo.git",
    ].join("\n");

    const redacted = redactInlineSecrets(sample);
    expect(redacted).toContain("[redacted private key]");
    expect(redacted).toContain("Bearer [redacted]");
    expect(redacted).toContain("Basic [redacted]");
    expect(redacted).toContain("Authorization: [redacted]");
    expect(redacted).toContain("Cookie: [redacted]");
    expect(redacted).not.toContain("sk-ant-");
    expect(redacted).not.toContain("sk-proj-");
    expect(redacted).not.toContain("sk_live_");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("ghp_1234567890abcdef1234");
    expect(redacted).not.toContain("github_pat_1234567890abcdef");
    expect(redacted).not.toContain("xoxb-123456789012");
    expect(redacted).not.toContain("my-super-secret");
    expect(redacted).not.toContain("supersecret");
    expect(redacted).not.toContain("mykey123");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("https://[redacted]@example.com/repo.git");
  });

  it("deeply redacts plain objects and arrays without mutating inputs or breaking non-plain objects and cycles", () => {
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const original: Record<string, unknown> = {
      nested: ["Bearer topsecret.token.value", { safe: "hello" }],
      createdAt,
    };
    original.self = original;

    const redacted = redactSecretsInValue(original) as Record<string, unknown>;
    expect(redacted).not.toBe(original);
    expect(original.nested).toEqual(["Bearer topsecret.token.value", { safe: "hello" }]);
    expect((redacted.nested as unknown[])[0]).toBe("Bearer [redacted]");
    expect((redacted.nested as unknown[])[1]).toEqual({ safe: "hello" });
    expect(redacted.createdAt).toBe(createdAt);
    expect(redacted.self).toBe("[circular reference]");
  });
});
