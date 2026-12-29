import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Step = {
  name?: string;
  uses?: string;
  "working-directory"?: string;
  run?: string;
  if?: string;
  shell?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};

type Job = {
  "runs-on"?: string;
  if?: string;
  strategy?: { "fail-fast"?: boolean; matrix?: { os?: string[] } };
  steps?: Step[];
};

type Workflow = { jobs: Record<string, Job>; concurrency?: { group?: string; "cancel-in-progress"?: unknown } };

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL("package.json", root), "utf8"));
const workflowDirectory = fileURLToPath(new URL(".github/workflows/", root));
const workflows = fs.readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/.test(name));

const readWorkflow = (file: string): Workflow =>
  parse(fs.readFileSync(new URL(`.github/workflows/${file}`, root), "utf8")) as Workflow;

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

const RUNNERS = { linux: "ubuntu-latest", windows: "windows-latest" } as const;
type RunnerOs = keyof typeof RUNNERS;

// The only conditions allowed to narrow a step or job to one platform. Any other
// condition leaves the platform unknown, so the command counts for neither OS.
const OS_GATES: Record<RunnerOs, string> = {
  linux: "runner.os == 'Linux'",
  windows: "runner.os == 'Windows'",
};

const isUnexpectedGate = (condition: string | undefined): boolean =>
  condition !== undefined && !Object.values(OS_GATES).includes(condition);

// A gate admits an OS only when it is absent or names exactly that runner.
const admits = (condition: string | undefined, os: RunnerOs): boolean =>
  condition === undefined || condition === OS_GATES[os];

// Steps of a named job, asserted present so a rename fails instead of throwing.
function stepsOf(workflow: Workflow, job: string): Step[] {
  expect(workflow.jobs[job], `${job} job must exist`).toBeDefined();
  return workflow.jobs[job]!.steps ?? [];
}

// Jobs a runner actually executes on: a literal runner label, or a matrix that
// lists it. A job `if` has to admit the OS as well, or the job runs nowhere we
// can attribute, and the parity check below fails instead of passing vacuously.
function jobsOn(workflow: Workflow, os: RunnerOs): Job[] {
  return Object.values(workflow.jobs).filter(
    (job) =>
      admits(job.if, os) &&
      (job["runs-on"] === RUNNERS[os] ||
        (job["runs-on"] === "${{ matrix.os }}" && (job.strategy?.matrix?.os ?? []).includes(RUNNERS[os]))),
  );
}

function runText(workflow: Workflow, os: RunnerOs): string {
  return jobsOn(workflow, os)
    .flatMap((job) =>
      (job.steps ?? [])
        .filter((step) => admits(step.if, os))
        .map((step) => collapse(step.run ?? "")),
    )
    .join("\n");
}

// Every run command the single `check` job executed at 952477bf, the layout the
// four-job split replaced, with the platforms that executed it. Nothing here may
// disappear: each entry has to survive verbatim in some job that still runs on
// the platform that ran it.
const LEGACY_CHECK_COMMANDS: ReadonlyArray<{ run: string; os: readonly RunnerOs[] }> = [
  { run: "git config --global core.autocrlf false", os: ["linux", "windows"] },
  { run: "mkdir -p /tmp", os: ["windows"] },
  { run: "choco install ripgrep -y --no-progress", os: ["windows"] },
  { run: "sudo apt-get update", os: ["linux"] },
  { run: "sudo apt-get install -y ripgrep bubblewrap python3", os: ["linux"] },
  { run: "bun install --frozen-lockfile", os: ["linux", "windows"] },
  { run: "bun run proof:check", os: ["linux"] },
  { run: "cargo run --locked --manifest-path native-proof/Cargo.toml", os: ["linux"] },
  { run: "cargo test --locked --manifest-path native/Cargo.toml", os: ["linux", "windows"] },
  { run: "bun run typecheck", os: ["linux", "windows"] },
  { run: "bun run build", os: ["linux", "windows"] },
  { run: "bun run lint:commits", os: ["linux"] },
  { run: "bunx vitest run tests/ci-workflows.test.ts", os: ["linux", "windows"] },
  { run: "bun run proof:dist", os: ["linux", "windows"] },
  { run: "bunx vitest run tests/type-checker.test.ts", os: ["windows"] },
  { run: "bun run test:affected", os: ["linux", "windows"] },
  { run: "bun test tests/continuation.test.ts", os: ["linux", "windows"] },
  { run: "bun run test:smoke", os: ["linux", "windows"] },
];

describe("CI Node runtime prerequisites", () => {
  it("runs Python diagnostics with an explicit modern interpreter on both platforms", () => {
    const workflow = readWorkflow("test.yml");
    const steps = stepsOf(workflow, "check");
    const { strategy } = workflow.jobs.check!;
    expect(strategy!.matrix!.os).toEqual(["ubuntu-latest", "windows-latest"]);
    const setup = steps.findIndex((step) => step.uses?.startsWith("actions/setup-python@"));
    const diagnostics = steps.findIndex((step) => step.run?.startsWith("bunx vitest run ") && step.run.split(/\s+/).includes("tests/kernel-errors.test.ts"));
    expect(setup).toBeGreaterThanOrEqual(0);
    expect(steps[setup]!.with!["python-version"]).toBe("3.14");
    expect(steps[setup]!.if).toBeUndefined();
    expect(diagnostics).toBeGreaterThan(setup);
    expect(steps[diagnostics]!.if).toBeUndefined();
    const prerequisites = steps.find((step) => step.run?.includes("choco install ripgrep"));
    expect(prerequisites!.run).toContain("mkdir -p /tmp");
  });

  it("keeps every fixed assurance floor unconditional in one Vitest launch", () => {
    const steps = stepsOf(readWorkflow("test.yml"), "check");
    const verifiedOnDisk = fs
      .readdirSync(fileURLToPath(new URL("tests/", root)))
      .filter((name) => /^verified-.+\.test\.ts$/.test(name))
      .map((name) => name.replace(/\.test\.ts$/, ""))
      .sort();
    const required = ["ci-workflows", "kernel-errors", ...verifiedOnDisk];
    const batches = steps.filter(step => step.run?.startsWith("bunx vitest run ") && step.run.includes("tests/verified-kernels.test.ts"));
    expect(batches).toHaveLength(1); expect(batches[0]!.if).toBeUndefined();
    const files = batches[0]!.run!.split(/\s+/).slice(3);
    expect(files).toHaveLength(required.length);
    for (const name of required) expect(files.filter(file => file === `tests/${name}.test.ts`)).toHaveLength(1);
  });

  it("runs factory gate certification on Linux only, right after the bundled kernel check", () => {
    const workflow = readWorkflow("test.yml");
    const steps = stepsOf(workflow, "check");
    const dist = steps.findIndex((step) => step.run === "bun run proof:dist");
    const certify = steps.findIndex((step) => step.run === "bun run certify:factory");
    expect(dist).toBeGreaterThanOrEqual(0);
    expect(certify).toBe(dist + 1);
    expect(steps[certify]!.name).toBe("Run factory gate certification");
    expect(steps[certify]!.if).toBe(OS_GATES.linux);
    expect(runText(workflow, "windows")).not.toContain("bun run certify:factory");
    expect(runText(workflow, "linux")).toContain("bun run certify:factory");
    expect((manifest.scripts as Record<string, string>)["certify:factory"]).toBeTruthy();
  });

  it("checks conventional commit messages in Linux CI", () => {
    const steps = stepsOf(readWorkflow("test.yml"), "static");
    const step = steps.find((entry) => entry.run === "bun run lint:commits");
    expect(step).toBeDefined();
    expect(step?.if).toBe("runner.os == 'Linux'");
  });

  it("checks the standalone memory package on both platforms", () => {
    const steps = stepsOf(readWorkflow("test.yml"), "static");
    const step = steps.find((entry) => entry.name === "Test standalone memory package");
    expect(step!["working-directory"]).toBe("packages/pi-recall");
    expect(step!.if).toBeUndefined();
    expect(step!.run).toContain("bun run typecheck");
    expect(step!.run).toContain("tests/continuation.test.ts");
  });

  it.each(workflows)("%s configures the declared Node runtime before install and execution", (file) => {
    const workflow = readWorkflow(file) as { jobs: Record<string, { steps?: Step[] }> };
    for (const [job, { steps = [] }] of Object.entries(workflow.jobs)) {
      const executions = steps.flatMap((step, index) => /\b(?:node|bun|bunx)\s/.test(step.run ?? "") ? [index] : []);
      if (executions.length === 0) continue;
      const setup = steps.findIndex((step) => step.uses?.startsWith("actions/setup-node@"));
      expect(setup, `${file}:${job} must set up Node, not rely on the runner default`).toBeGreaterThanOrEqual(0);
      const checkout = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkout).toBeGreaterThanOrEqual(0);
      expect(checkout).toBeLessThan(setup);
      expect(manifest.engines.node).toBeTruthy();
      expect(steps[setup]!.with?.["node-version-file"]).toBe("package.json");
      expect(steps[setup]!.with?.["node-version"]).toBeUndefined();
      expect(steps[setup]!.if).toBeUndefined();
      for (const index of executions) {
        expect(setup, `${file}:${job} must set up Node before ${steps[index]!.run}`).toBeLessThan(index);
      }
    }
  });
});

describe("CI job split", () => {
  it("runs required Blood toolchain, integration and native parity checks in a dedicated Linux job", () => {
    const workflow = readWorkflow("test.yml");
    const steps = stepsOf(workflow, "blood");
    expect(workflow.jobs.blood!["runs-on"]).toBe("ubuntu-latest");
    expect(workflow.jobs.blood!.if).toBeUndefined();
    expect(workflow.jobs.blood!.strategy).toBeUndefined();
    const install = steps.find(step => step.name === "Install Blood 0.0.26 toolchain");
    expect(install?.if).toBeUndefined();
    expect(install?.run).toContain("sudo apt-get update && sudo apt-get install -y clang lld");
    expect(install?.run).toContain("https://raw.githubusercontent.com/anomalyco/blood/v0.0.26/tools/install/install.sh");
    expect(install?.run).toContain("sh /tmp/blood-install.sh --version 0.0.26");
    expect(install?.run).toContain('"$HOME/.blood/bin/blood" --version');
    expect(install?.run).toContain('echo "$HOME/.blood/bin" >> "$GITHUB_PATH"');
    const checks = steps.find(step => step.run?.includes("blood check && blood lint && blood test"));
    expect(checks?.if).toBeUndefined();
    expect(checks?.run).toContain("(cd blood && blood check && blood lint && blood test)");
    expect(checks?.run).toContain("(cd blood/native_proxy && blood test --asan && blood test --ubsan && blood test --fuzz 3000)");
    const integration = steps.find(step => step.name === "Run Blood integration and parity suites");
    expect(integration).toBeDefined();
    expect(integration?.if).toBeUndefined();
    expect(integration?.env?.PI_FABRIC_REQUIRE_BLOOD_TESTS).toBe("1");
    expect(integration?.env?.BLOOD_NATIVE_TEST_BIN).toBe("/tmp/pf-blood-native-test-bin");
    expect(integration?.run).toContain("bunx vitest run tests/blood-fabric-core.test.ts tests/blood-native-proxy.test.ts tests/blood-fabric-store.test.ts");
    expect(integration?.run).toContain("PI_FABRIC_NATIVE_BACKEND=blood bunx vitest run tests/native-tty-proxy.test.ts");
    expect(runText(workflow, "windows")).not.toContain("blood check");
  });

  it("gives every push run its own concurrency group so a later push never cancels a pending one", () => {
    const concurrency = readWorkflow("test.yml").concurrency;
    expect(concurrency?.group).toContain("github.run_id");
    expect(concurrency?.group).not.toContain("github.ref");
    expect(concurrency?.["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
  });

  it("proves the kernels in a dedicated Linux job with no OS gate", () => {
    const workflow = readWorkflow("test.yml");
    expect(workflow.jobs.proofs!["runs-on"]).toBe("ubuntu-latest");
    expect(workflow.jobs.proofs!.strategy).toBeUndefined();
    const steps = stepsOf(workflow, "proofs").filter((entry) => entry.run === "bun run proof:check");
    expect(steps).toHaveLength(1);
    expect(steps[0]!.if).toBeUndefined();
    // Windows would have to provision the prover toolchain, so the command may
    // not appear anywhere a Windows runner executes.
    expect(runText(workflow, "windows")).not.toContain("bun run proof:check");
  });

  it("runs the curated smoke floor on both platforms from its own job", () => {
    const workflow = readWorkflow("test.yml");
    const steps = stepsOf(workflow, "smoke");
    const smoke = steps.filter((entry) => entry.run === "bun run test:smoke");
    expect(smoke).toHaveLength(1);
    expect(smoke[0]!.if).toBeUndefined();
    expect(workflow.jobs.smoke!.strategy!.matrix!.os).toEqual(["ubuntu-latest", "windows-latest"]);
    const temp = steps.find((entry) => entry.run === "mkdir -p /tmp");
    expect(temp!.if).toBe("runner.os == 'Windows'");
    // PowerShell has no `mkdir -p`, so the step has to borrow Git Bash.
    expect(temp!.shell).toBe("bash");
    // The smoke files need neither the prover nor a packaged toolchain.
    expect(steps.some((entry) => /proof:check|choco install|apt-get install/.test(entry.run ?? ""))).toBe(false);
  });

  it.each(["static", "check"] as const)("checks out full history in %s so the base commit exists", (job) => {
    const checkout = stepsOf(readWorkflow("test.yml"), job).find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout, `${job} must check out the repository`).toBeDefined();
    expect(checkout!.with?.["fetch-depth"], `${job} diffs a base commit`).toBe(0);
  });

  it("keeps the check matrix names and lets both platforms finish when one fails", () => {
    const workflow = readWorkflow("test.yml");
    const check = workflow.jobs.check!;
    expect(check.strategy!["fail-fast"]).toBe(false);
    expect(check.strategy!.matrix!.os).toEqual(["ubuntu-latest", "windows-latest"]);
    expect(check["runs-on"]).toBe("${{ matrix.os }}");
  });

  it("never narrows a preserved command to fewer platforms than it needs", () => {
    const workflow = readWorkflow("test.yml");
    const gated = Object.entries(workflow.jobs).flatMap(([name, job]) =>
      (job.steps ?? [])
        .filter((step) => step.if !== undefined)
        .flatMap((step) =>
          LEGACY_CHECK_COMMANDS.filter((command) => collapse(step.run ?? "").includes(collapse(command.run))).map(
            (command) => ({ name, condition: step.if!, command }),
          ),
        ),
    );
    // Guard against a vacuous pass: the split really does gate preserved
    // commands. Ungated ones are covered by the per-OS parity check below.
    expect(gated.length).toBeGreaterThan(0);
    for (const { name, condition, command } of gated) {
      // An unrecognized condition hides the platform, and a recognized one may
      // only drop a platform the command never ran on at 952477bf.
      for (const os of command.os) {
        expect(admits(condition, os), `${name} gates ${command.run} away from ${os} with ${condition}`).toBe(
          true,
        );
      }
    }
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(isUnexpectedGate(job.if), `${name} gates the whole job`).toBe(false);
    }
  });

  it.each([...Object.keys(RUNNERS)] as RunnerOs[])("still runs every single-job command on %s", (os) => {
    const workflow = readWorkflow("test.yml");
    const text = runText(workflow, os);
    for (const command of LEGACY_CHECK_COMMANDS) {
      if (!command.os.includes(os)) continue;
      expect(text, `${os} lost: ${command.run}`).toContain(collapse(command.run));
    }
  });
});

describe("CI dependency cache", () => {
  const cachePath = "~/.bun/install/cache";
  const keyParts = ["bun-", "runner.os", "hashFiles('bun.lock', 'packages/pi-recall/bun.lock')"];

  function expectBunCache(file: string, job: string, definition: Job) {
    const steps = definition.steps ?? [];
    const caches = steps.filter((step) => step.uses?.startsWith("actions/cache@"));
    if (!steps.some((step) => /\bbun\s+install\b/.test(step.run ?? ""))) {
      const unused = caches.filter((step) => step.with?.path === cachePath);
      expect(unused, `${file}:${job} restores a bun cache it never installs from`).toHaveLength(0);
      return;
    }
    expect(caches, `${file}:${job} needs one bun cache`).toHaveLength(1);
    expect(caches[0]!.with?.path).toBe(cachePath);
    const key = String(caches[0]!.with?.key);
    for (const part of keyParts) expect(key, `${file}:${job} cache key`).toContain(part);
    const install = steps.findIndex((step) => step.run === "bun install --frozen-lockfile");
    expect(install, `${file}:${job} installs dependencies`).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf(caches[0]!)).toBeLessThan(install);
    // Windows restored this archive in 50-76s to save about 20s of bun install
    // (run 48954104563, attempt 2), so jobs that run there cache on Linux only.
    const onWindows = definition["runs-on"] === RUNNERS.windows || (definition.strategy?.matrix?.os ?? []).includes(RUNNERS.windows);
    if (onWindows) expect(caches[0]!.if, `${file}:${job} cache gate`).toBe(OS_GATES.linux);
  }

  it.each(workflows)("restores the bun cache before bun install in every job of %s", (file) => {
    const workflow = readWorkflow(file);
    for (const [job, definition] of Object.entries(workflow.jobs)) {
      expectBunCache(file, job, definition);
    }
  });
});

describe("Publish workflow", () => {
  it("refuses to run for forks that cannot mint a publish credential", () => {
    // The whole expression, operators included: `||` keeps upstream pushes and
    // dry runs alive, so a flipped operator has to fail here.
    expect(readWorkflow("publish.yml").jobs.publish!.if).toBe(
      "github.repository == 'fabric-runtime/pi-fabric' || (github.event_name == 'workflow_dispatch' && inputs.dry_run)",
    );
  });

  it("lets prepack type check instead of repeating it in a step", () => {
    const steps = stepsOf(readWorkflow("publish.yml"), "publish");
    expect(steps.some((step) => /bun run typecheck/.test(step.run ?? ""))).toBe(false);
    const scripts = manifest.scripts as Record<string, string>;
    expect(scripts.prepack).toContain("bun run typecheck");
    const pack = steps.find((step) => step.run?.includes("bun pm pack"));
    expect(pack!.if).toBe("steps.release.outputs.mode != 'skip'");
    expect(pack!.run).toContain("bun run --if-present prepublishOnly");
  });

  it("prepares Bun and Rust tooling only when a release is actually pending", () => {
    const steps = stepsOf(readWorkflow("publish.yml"), "publish");
    const release = steps.findIndex((step) => step.name === "Find versions npm does not have");
    expect(release).toBeGreaterThanOrEqual(0);
    expect(steps[release]!.if).toBeUndefined();
    for (const action of ["oven-sh/setup-bun@", "dtolnay/rust-toolchain@", "messense/setup-cargo-portable@"]) {
      const index = steps.findIndex((step) => step.uses?.startsWith(action));
      expect(index, `${action} must move behind the release decision`).toBeGreaterThan(release);
      expect(steps[index]!.if).toBe("steps.release.outputs.mode != 'skip'");
    }
  });
});
