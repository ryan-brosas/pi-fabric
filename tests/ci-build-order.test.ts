import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Step = { name?: string; run?: string; uses?: string; if?: string };

type Job = { "runs-on"?: string; strategy?: { "fail-fast"?: boolean; matrix?: { os?: string[] } }; steps: Step[] };

const workflow = parse(fs.readFileSync(fileURLToPath(new URL("../.github/workflows/test.yml", import.meta.url)), "utf8")) as {
  jobs: Record<string, Job>;
};
const jobs = Object.entries(workflow.jobs);
const readJson = <T,>(path: string) => JSON.parse(fs.readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")) as T;

describe("CI build prerequisites", () => {
  it("builds the published workers before every test step in every job that tests", () => {
    const testing: string[] = [];
    for (const [id, { steps }] of jobs) {
      const tests = steps.flatMap((step, index) => /^(bunx vitest|bun run test:)/.test(step.run ?? "") ? [index] : []);
      if (tests.length === 0) continue;
      testing.push(id);
      const build = steps.findIndex((step) => step.run === "bun run build");
      expect(build, `${id} must build dist before testing`).toBeGreaterThanOrEqual(0);
      for (const index of tests) expect(build, `build must precede ${steps[index]!.name}`).toBeLessThan(index);
    }
    // The split must not lose a testing job: the fixed/affected floor and the
    // curated smoke floor both execute built entrypoints.
    expect(testing.sort()).toEqual(["check", "smoke", "smoke-arch"]);
  });

  it("proves the kernels with the receipt's pinned gdp-wired in its own job", () => {
    const { prover } = readJson<{ prover: string }>("../src/verified/generated/manifest.json");
    const pkg = readJson<{ devDependencies: Record<string, string> }>("../package.json");
    expect(prover).toBe(`gdp-wired@${pkg.devDependencies["gdp-wired"]}`);
    const proofs = workflow.jobs.proofs!;
    expect(proofs["runs-on"]).toBe("ubuntu-latest");
    const proof = proofs.steps.findIndex((step) => step.run === "bun run proof:check");
    expect(proof).toBeGreaterThanOrEqual(0);
    expect(proofs.steps[proof]!.if).toBeUndefined();
    // Proofs are their own job, so no build can ever precede them; keep that
    // independence rather than reintroducing an ordering the old job had.
    expect(proofs.steps.some((step) => /bun run build/.test(step.run ?? ""))).toBe(false);
    for (const [, { steps }] of jobs) {
      expect(steps.some((step) => /bendlang|bend\.tar/.test(step.run ?? ""))).toBe(false);
    }
  });

  it("keeps proving before building on the publish path", () => {
    const { scripts } = readJson<{ scripts: Record<string, string> }>("../package.json");
    const prepack = scripts.prepack!;
    const proof = prepack.indexOf("bun run proof:check");
    const build = prepack.indexOf("bun run build");
    expect(proof).toBeGreaterThanOrEqual(0);
    expect(build).toBeGreaterThan(proof);
  });

  it("refreshes apt metadata before installing Linux runtime prerequisites", () => {
    const prerequisites = workflow.jobs.check!.steps.find((step) => step.name === "Install runtime prerequisites")?.run ?? "";
    const update = prerequisites.indexOf("sudo apt-get update");
    const install = prerequisites.indexOf("sudo apt-get install");
    expect(update).toBeGreaterThanOrEqual(0);
    expect(install).toBeGreaterThan(update);
  });

  it("lets both platforms finish when one fails in every matrix job", () => {
    const matrix = jobs.flatMap(([id, job]) => job.strategy?.matrix ? [id] : []);
    expect(matrix.sort()).toEqual(["check", "smoke", "static"]);
    for (const [id, job] of jobs) {
      if (!job.strategy?.matrix) continue;
      expect(job.strategy["fail-fast"], id).toBe(false);
      expect(job.strategy.matrix.os, id).toEqual(["ubuntu-latest", "windows-latest"]);
    }
  });
});
