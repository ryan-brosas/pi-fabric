import { describe, expect, it } from "vitest";
import {
  FABRIC_EXECUTION_TRACE_KIND,
  FABRIC_EXECUTION_TRACE_VERSION,
  type FabricExecutionTraceV1,
} from "../src/audit/trace.js";
import { formatFailureProgress } from "../src/failure-progress.js";

const trace = (
  outcome: FabricExecutionTraceV1["outcome"],
  operations: FabricExecutionTraceV1["operations"],
): FabricExecutionTraceV1 => ({
  kind: FABRIC_EXECUTION_TRACE_KIND,
  version: FABRIC_EXECUTION_TRACE_VERSION,
  outcome,
  phases: [],
  operations,
  counts: {
    droppedValues: 0,
    truncatedValues: 0,
    redactedValues: 0,
    droppedOperations: 0,
  },
});

describe("formatFailureProgress", () => {
  it("reports completed refs and paths without exposing results", () => {
    const formatted = formatFailureProgress(trace("failed", [
      {
        type: "call",
        sequence: 0,
        ref: "pi.read",
        args: { path: "src/input.ts", offset: 10, limit: 20 },
        outcome: "succeeded",
        result: "sensitive source text",
      },
      {
        type: "call",
        sequence: 1,
        ref: "pi.edit",
        args: { path: "src/output.ts" },
        outcome: "succeeded",
        result: { ok: true },
      },
      {
        type: "call",
        sequence: 2,
        ref: "pi.bash",
        args: { command: "npm test -- --runInBand" },
        outcome: "failed",
        error: "tests failed",
      },
    ]));

    expect(formatted).toContain("pi.read(src/input.ts); pi.edit(src/output.ts)");
    expect(formatted).toContain("inspect before repeating mutations");
    expect(formatted).not.toContain("sensitive source text");
    expect(formatted).not.toContain("npm test");
  });

  it("stays absent for successful runs or failures with no completed calls", () => {
    expect(formatFailureProgress(trace("succeeded", []))).toBeUndefined();
    expect(formatFailureProgress(trace("failed", [{
      type: "call",
      sequence: 0,
      ref: "pi.bash",
      args: {},
      outcome: "failed",
    }]))).toBeUndefined();
  });

  const setup = ["fabric.discovery.compatibility", "native.load"].map((ref, sequence) => ({
    type: "call" as const, ref, sequence, args: {}, outcome: "succeeded" as const,
  }));

  it("warns about a failed command without reporting setup as completed work", () => {
    const run = trace("failed", [...setup, {
      type: "call", sequence: 2, ref: "pi.bash", args: {}, outcome: "failed",
    }]);
    expect(formatFailureProgress(run, true)).toBe("Check for partial changes before retrying mutations.");
    expect(formatFailureProgress(run)).toContain("fabric.discovery.compatibility; native.load");
    expect(run.operations.map(op => op.ref)).toEqual(["fabric.discovery.compatibility", "native.load", "pi.bash"]);
  });

  it("reserves all eight completion slots for user work after setup", () => {
    const edits = Array.from({ length: 9 }, (_, i) => ({
      type: "call" as const, sequence: i + 2, ref: "pi.edit", args: { path: `${i}.ts` }, outcome: "succeeded" as const,
    }));
    const text = formatFailureProgress(trace("timed_out", [...setup, ...edits]), true);
    expect(text).toContain("pi.edit(7.ts); +1 more");
    expect(text).toContain("inspect before repeating mutations");
    expect(text).not.toContain("native.load");
  });

  it("keeps explicit discovery and later load calls visible", () => {
    const explicit = { ...setup[0]!, args: { query: "foo" } };
    const text = formatFailureProgress(trace("failed", [explicit, setup[1]!]), true);
    expect(text).toContain("fabric.discovery.compatibility; native.load");
    expect(formatFailureProgress(trace("failed", [setup[0]!]), true)).toContain("fabric.discovery.compatibility");
    const later = { ...setup[1]!, sequence: 2 };
    expect(formatFailureProgress(trace("failed", [...setup, later]), true)).toContain("native.load.");
  });

  it("bounds long call lists and paths", () => {
    const operations: FabricExecutionTraceV1["operations"] = Array.from(
      { length: 12 },
      (_, sequence) => ({
        type: "call",
        sequence,
        ref: "pi.edit",
        args: { path: `src/${"nested/".repeat(30)}file-${sequence}.ts` },
        outcome: "succeeded",
      }),
    );
    const formatted = formatFailureProgress(trace("failed", operations));
    expect(formatted).toContain("+4 more");
    expect(formatted!.length).toBeLessThan(1_200);
  });
});
