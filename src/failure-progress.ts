import type { FabricExecutionTraceV1 } from "./audit/trace.js";

const MAX_COMPLETED_CALLS = 8;
const MAX_PATH_CHARS = 100;

const compactPath = (value: string): string => {
  const singleLine = value.replaceAll(/\s+/g, " ").trim();
  if (singleLine.length <= MAX_PATH_CHARS) return singleLine;
  return `…${singleLine.slice(-(MAX_PATH_CHARS - 1))}`;
};

const SETUP_PREFIX = ["fabric.discovery.compatibility", "native.load"];

export const formatFailureProgress = (
  trace: FabricExecutionTraceV1,
  nativeStoreBootstrap = false,
): string | undefined => {
  if (trace.outcome === "succeeded") return undefined;
  const hasLeadingSetupPair = nativeStoreBootstrap && SETUP_PREFIX.every((ref, index) => {
    const op = trace.operations[index];
    return op?.sequence === index && op.ref === ref && op.outcome === "succeeded" && Object.keys(op.args).length === 0;
  });
  const start = hasLeadingSetupPair ? SETUP_PREFIX.length : 0;
  const completed = trace.operations.filter(
    (operation, index) => index >= start && operation.outcome === "succeeded",
  );
  if (completed.length === 0) {
    return hasLeadingSetupPair
      ? "Check for partial changes before retrying mutations."
      : undefined;
  }
  const summaries = completed.slice(0, MAX_COMPLETED_CALLS).map((operation) => {
    const path = operation.args.path;
    return typeof path === "string"
      ? `${operation.ref}(${compactPath(path)})`
      : operation.ref;
  });
  const omitted = completed.length - summaries.length;
  return [
    `Completed before the outer failure (outputs not returned): ${summaries.join("; ")}${
      omitted > 0 ? `; +${omitted} more` : ""
    }.`,
    "Successful calls may already have changed the workspace; inspect before repeating mutations.",
  ].join("\n");
};
