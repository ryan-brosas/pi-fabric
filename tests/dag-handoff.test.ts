import { describe, expect, it } from "vitest";
import { buildUpstreamDagHandoff, type DaemonDagUpstreamEntry } from "../src/daemon/dag-handoff.js";
import type { DaemonConversationWorktreeMeta, DaemonFactoryJob } from "../src/daemon/protocol.js";

const makeJob = (overrides: Partial<DaemonFactoryJob> = {}): DaemonFactoryJob => ({
  id: "job-child",
  pool: "default",
  kind: "agent",
  payload: { prompt: "Continue downstream work" },
  status: "Queued",
  priority: 0,
  attempts: 0,
  maxAttempts: 1,
  nextRunAt: 1_700_000_000_000,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  cwd: "/repo",
  ...overrides,
});

const makeWorktree = (overrides: Partial<DaemonConversationWorktreeMeta> = {}): DaemonConversationWorktreeMeta => ({
  gitRoot: "/repo",
  path: "/repo/.worktrees/wt-1",
  cwd: "/repo/.worktrees/wt-1",
  branch: "fabric/wt-1",
  baseRef: "main",
  ...overrides,
});

describe("buildUpstreamDagHandoff", () => {
  it("returns rawText unchanged when dependsOn is empty, upstreams is empty, or injectUpstream is false", () => {
    const raw = "Run final integration";
    const upstream: DaemonDagUpstreamEntry = {
      jobId: "job-up",
      job: makeJob({ id: "job-up", status: "Completed", result: { text: "done" } }),
    };

    expect(buildUpstreamDagHandoff(makeJob({ dependsOn: [] }), [upstream], raw)).toBe(raw);
    expect(buildUpstreamDagHandoff(makeJob(), [upstream], raw)).toBe(raw);
    expect(buildUpstreamDagHandoff(makeJob({ dependsOn: ["job-up"] }), [], raw)).toBe(raw);
    expect(
      buildUpstreamDagHandoff(
        makeJob({ dependsOn: ["job-up"], payload: { prompt: raw, injectUpstream: false } }),
        [upstream],
        raw,
      ),
    ).toBe(raw);
  });

  it("formats multiple upstreams in order with worktree fallback, merge outcomes, errors, and structured results", () => {
    const upstreams: DaemonDagUpstreamEntry[] = [
      {
        jobId: "job-1",
        job: makeJob({
          id: "job-1",
          status: "Completed",
          conversationId: "conv-1",
          payload: { name: "build-core" },
          result: {
            text: "Core module built",
            worktree: makeWorktree({ branch: "fabric/core", baseRef: "main", path: "/repo/.wt/core" }),
            pipeline: {
              merge: {
                merged: true,
                targetHead: "abc1234",
                targetBranch: "main",
              },
            },
          },
        }),
        fallbackWorktree: makeWorktree({ branch: "fabric/ignored" }),
      },
      {
        jobId: "job-2",
        job: makeJob({
          id: "job-2",
          status: "Completed",
          payload: {},
          result: {
            structured: { files: 3, ok: true },
            pipeline: {
              merge: {
                merged: false,
                parked: true,
                parkReason: "conflicts",
                branch: "fabric/ui",
              },
            },
          },
        }),
        fallbackWorktree: makeWorktree({ branch: "fabric/ui", baseRef: "main", path: "/repo/.wt/ui" }),
      },
      {
        jobId: "job-3",
        job: makeJob({
          id: "job-3",
          status: "DeadLetter",
          error: "Tests failed in verify step",
          result: {
            text: "should be shadowed by error",
            pipeline: {
              merge: {
                merged: false,
              },
            },
          },
        }),
      },
      {
        jobId: "job-4-missing",
        fallbackWorktree: makeWorktree({ branch: "fabric/ghost" }),
      },
    ];

    const child = makeJob({ dependsOn: ["job-1", "job-2", "job-3", "job-4-missing"] });
    const out = buildUpstreamDagHandoff(child, upstreams, "Synthesize everything");

    expect(out.startsWith("<upstream_dependencies>\n")).toBe(true);
    expect(out.endsWith("\n</upstream_dependencies>\n\nSynthesize everything")).toBe(true);

    expect(out).toContain("[0] job-1 (status: Completed, name: build-core, conversation: conv-1)");
    expect(out).toContain("branch: fabric/core, base: main, path: /repo/.wt/core");
    expect(out).not.toContain("fabric/ignored");
    expect(out).toContain("merge: merged commit abc1234 into main");
    expect(out).toContain("result: Core module built");

    expect(out).toContain("[1] job-2 (status: Completed)");
    expect(out).toContain("branch: fabric/ui, base: main, path: /repo/.wt/ui");
    expect(out).toContain("merge: parked (conflicts) on fabric/ui");
    expect(out).toContain('result: {"files":3,"ok":true}');

    expect(out).toContain("[2] job-3 (status: DeadLetter)");
    expect(out).toContain("merge: not merged");
    expect(out).toContain("error: Tests failed in verify step");
    expect(out).not.toContain("should be shadowed by error");

    expect(out).toContain("[3] job-4-missing (status: missing)");
    expect(out).toContain("branch: fabric/ghost, base: main, path: /repo/.worktrees/wt-1");
  });

  it("uses commitSha when targetHead is absent on merged pipeline result", () => {
    const out = buildUpstreamDagHandoff(
      makeJob({ dependsOn: ["job-sha"] }),
      [
        {
          jobId: "job-sha",
          job: makeJob({
            id: "job-sha",
            status: "Completed",
            result: {
              pipeline: {
                merge: {
                  merged: true,
                  commitSha: "deadbeef",
                  targetBranch: "release",
                },
              },
            },
          }),
        },
      ],
      "Next",
    );
    expect(out).toContain("merge: merged commit deadbeef into release");
  });

  it("clips individual dependency blocks at <= 2400 chars and total injected block at <= 8000 chars", () => {
    const hugeText = "A".repeat(4_000);
    const singleOut = buildUpstreamDagHandoff(
      makeJob({ dependsOn: ["job-big"] }),
      [
        {
          jobId: "job-big",
          job: makeJob({
            id: "job-big",
            status: "Completed",
            result: { text: hugeText },
          }),
        },
      ],
      "tail-prompt",
    );
    const singleInjected = singleOut.slice(0, singleOut.length - "tail-prompt".length);
    const singleInner = singleInjected
      .replace("<upstream_dependencies>\n", "")
      .replace("\n</upstream_dependencies>\n\n", "");
    expect(singleInner.length).toBeLessThanOrEqual(2_400);
    expect(singleInner.endsWith("\n... [truncated]")).toBe(true);

    const manyUpstreams: DaemonDagUpstreamEntry[] = Array.from({ length: 6 }, (_, i) => ({
      jobId: `job-${i}`,
      job: makeJob({
        id: `job-${i}`,
        status: "Completed",
        result: { text: `${i}:` + "X".repeat(2_200) },
      }),
    }));
    const multiOut = buildUpstreamDagHandoff(
      makeJob({ dependsOn: manyUpstreams.map((u) => u.jobId) }),
      manyUpstreams,
      "final-task",
    );
    const multiInjected = multiOut.slice(0, multiOut.length - "final-task".length);
    expect(multiInjected.length).toBeLessThanOrEqual(8_000);
    expect(multiInjected).toContain("\n... [truncated]\n</upstream_dependencies>\n\n");
    expect(multiOut.endsWith("final-task")).toBe(true);
  });
});
