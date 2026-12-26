// Configuration reads must not import the process store or monitor engine.
export const DEFAULT_SHELL_HANG_MS = 120_000;
export const SHELL_HANG_MAX_MS = 600_000;
export const MAX_OBSERVATION_MS = 300_000;

// A host bridge can park a tool call beyond Fabric's ordinary program
// deadline, so the enclosing deadline must cover the requested observation
// plus time to return its receipt. A request shorter than the current budget
// is an ordinary poll: it returns undefined so a short poll cannot renew the
// deadline and repeated short polls cannot extend the program indefinitely.
export function bridgeWaitFloorMs(requested: unknown, budgetMs: number): number | undefined {
  if (typeof requested !== "number" || !Number.isSafeInteger(requested)) return undefined;
  const capped = Math.min(requested, MAX_OBSERVATION_MS);
  return capped >= budgetMs ? capped + 5_000 : undefined;
}
