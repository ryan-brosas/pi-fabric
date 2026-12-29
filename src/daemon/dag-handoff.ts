import type { DaemonConversationWorktreeMeta, DaemonFactoryJob } from "./protocol.js";

export interface DaemonDagUpstreamEntry {
  jobId: string;
  job?: DaemonFactoryJob | undefined;
  fallbackWorktree?: DaemonConversationWorktreeMeta | undefined;
}

const MAX_DEPENDENCY_BLOCK_CHARS = 2_400;
const MAX_TOTAL_INJECTED_CHARS = 8_000;
const TRUNCATION_SUFFIX = "\n... [truncated]";
const HANDOFF_PREFIX = "<upstream_dependencies>\n";
const HANDOFF_SUFFIX = "\n</upstream_dependencies>\n\n";

const clipWithSuffix = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_SUFFIX.length) {
    return TRUNCATION_SUFFIX.slice(0, maxChars);
  }
  return `${text.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
};

const safeJsonStringify = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asWorktreeMeta = (value: unknown): Partial<DaemonConversationWorktreeMeta> | undefined => {
  const rec = asRecord(value);
  if (!rec) return undefined;
  if (typeof rec.branch !== "string" || !rec.branch) return undefined;
  return {
    branch: rec.branch,
    ...(typeof rec.baseRef === "string" && rec.baseRef ? { baseRef: rec.baseRef } : {}),
    ...(typeof rec.path === "string" && rec.path ? { path: rec.path } : {}),
  };
};

const formatMergeSummary = (merge: Record<string, unknown>, fallbackBranch?: string): string => {
  if (merge.merged === true) {
    const sha =
      typeof merge.targetHead === "string" && merge.targetHead
        ? merge.targetHead
        : typeof merge.commitSha === "string" && merge.commitSha
          ? merge.commitSha
          : "unknown";
    const targetBranch =
      typeof merge.targetBranch === "string" && merge.targetBranch ? merge.targetBranch : "target";
    return `merge: merged commit ${sha} into ${targetBranch}`;
  }
  if (merge.parked === true) {
    const parkReason =
      typeof merge.parkReason === "string" && merge.parkReason ? merge.parkReason : "unknown";
    const branch =
      typeof merge.branch === "string" && merge.branch
        ? merge.branch
        : fallbackBranch ?? "unknown";
    return `merge: parked (${parkReason}) on ${branch}`;
  }
  return "merge: not merged";
};

const formatUpstreamEntry = (entry: DaemonDagUpstreamEntry, index: number): string => {
  const depJob = entry.job;
  const status = depJob ? depJob.status : "missing";
  const rawName = depJob?.payload && typeof depJob.payload.name === "string" ? depJob.payload.name.trim() : "";
  const headerParts = [`status: ${status}`];
  if (rawName) headerParts.push(`name: ${rawName}`);
  if (depJob?.conversationId) headerParts.push(`conversation: ${depJob.conversationId}`);

  const lines: string[] = [`[${index}] ${entry.jobId} (${headerParts.join(", ")})`];
  const result = asRecord(depJob?.result);
  const wt = asWorktreeMeta(result?.worktree) ?? entry.fallbackWorktree;
  if (wt?.branch) {
    const branchParts = [`branch: ${wt.branch}`];
    if (wt.baseRef) branchParts.push(`base: ${wt.baseRef}`);
    if (wt.path) branchParts.push(`path: ${wt.path}`);
    lines.push(branchParts.join(", "));
  }

  const pipeline = asRecord(result?.pipeline);
  const merge = asRecord(pipeline?.merge);
  if (merge) {
    lines.push(formatMergeSummary(merge, wt?.branch));
  }

  if (depJob?.error) {
    lines.push(`error: ${depJob.error}`);
  } else if (result) {
    const text =
      typeof result.text === "string" && result.text.length > 0
        ? result.text
        : result.structured !== undefined
          ? safeJsonStringify(result.structured)
          : undefined;
    if (text !== undefined) {
      lines.push(`result: ${text}`);
    }
  }

  return clipWithSuffix(lines.join("\n"), MAX_DEPENDENCY_BLOCK_CHARS);
};

/** Prepend a bounded summary of upstream DAG job outputs and worktree state to a child job prompt. */
export function buildUpstreamDagHandoff(
  job: DaemonFactoryJob,
  upstreams: readonly DaemonDagUpstreamEntry[],
  rawText: string,
): string {
  if (!job.dependsOn?.length || upstreams.length === 0 || job.payload.injectUpstream === false) {
    return rawText;
  }
  const blocks = upstreams.map((entry, index) => formatUpstreamEntry(entry, index));
  const maxBodyChars = MAX_TOTAL_INJECTED_CHARS - HANDOFF_PREFIX.length - HANDOFF_SUFFIX.length;
  const body = clipWithSuffix(blocks.join("\n\n"), maxBodyChars);
  return `${HANDOFF_PREFIX}${body}${HANDOFF_SUFFIX}${rawText}`;
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const upstreamGitRoot = (entry: DaemonDagUpstreamEntry): string | undefined => {
  const result = asRecord(entry.job?.result);
  return (
    nonEmptyString(asRecord(result?.worktree)?.gitRoot) ??
    nonEmptyString(asRecord(asRecord(result?.pipeline)?.merge)?.gitRoot) ??
    nonEmptyString(entry.fallbackWorktree?.gitRoot)
  );
};

const upstreamStartPoint = (entry: DaemonDagUpstreamEntry, targetGitRoot: string): string | undefined => {
  const result = asRecord(entry.job?.result);
  const gitRoot = upstreamGitRoot(entry);
  if (gitRoot && gitRoot !== targetGitRoot) return undefined;
  const wt = asWorktreeMeta(result?.worktree) ?? entry.fallbackWorktree;
  const merge = asRecord(asRecord(result?.pipeline)?.merge);
  if (merge?.merged === true) {
    const sha = nonEmptyString(merge.targetHead) ?? nonEmptyString(merge.commitSha);
    if (sha && (gitRoot === targetGitRoot || (!gitRoot && Boolean(wt?.branch)))) return sha;
  }
  if (!wt?.branch) return undefined;
  return `refs/heads/${wt.branch}`;
};

/**
 * Pick the git ref a DAG child's worktree should start from so it builds on the
 * upstream job's work. Explicit `baseRef` wins; `chainWorktree: false` opts out;
 * `baseJobId` selects one upstream; otherwise exactly one upstream is chained.
 */
export function resolveUpstreamWorktreeStartPoint(input: {
  job: DaemonFactoryJob;
  upstreams: readonly DaemonDagUpstreamEntry[];
  targetGitRoot: string;
}): string | undefined {
  const { job, upstreams, targetGitRoot } = input;
  const payload = job.payload ?? {};
  const explicit = nonEmptyString(payload.baseRef);
  if (explicit) return explicit;
  if (payload.chainWorktree === false) return undefined;
  const baseJobId = nonEmptyString(payload.baseJobId);
  const selected = baseJobId
    ? upstreams.find((entry) => entry.jobId === baseJobId)
    : upstreams.length === 1
      ? upstreams[0]
      : undefined;
  return selected ? upstreamStartPoint(selected, targetGitRoot) : undefined;
}
