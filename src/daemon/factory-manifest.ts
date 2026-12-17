import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isFabricThinking } from "../thinking.js";
import { validateCron } from "./cron.js";
import type { DaemonFactoryStore } from "./factory-store.js";
import type {
  DaemonFactoryActorDefinition,
  DaemonFactoryActorUpsertParams,
  DaemonFactoryBreakerLimits,
  DaemonFactoryJobKind,
  DaemonFactoryRepoSyncResult,
  DaemonFactoryScheduleKind,
  DaemonFactoryScheduleUpsertParams,
} from "./protocol.js";

const MANIFEST_REL_PATH = path.join(".pi", "factory.json");
const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOP_LEVEL_KEYS = new Set(["$schema", "version", "schedules", "actors"]);
const STRIPPED_INTERNAL_KEYS = new Set([
  "origin",
  "healDepth",
  "healTargetKey",
  "healTargetConversationId",
  "triggerSource",
  "originActorId",
  "hopDepth",
  "idempotencyKey",
]);
const VALID_JOB_KINDS = new Set<DaemonFactoryJobKind>(["prompt", "agent", "actor_turn"]);
const VALID_SCHEDULE_KINDS = new Set<DaemonFactoryScheduleKind>(["cron", "interval", "once"]);
const VALID_DELIVERIES = new Set(["mailbox", "steer", "followUp", "nextTurn"]);
const VALID_RESPONSE_MODES = new Set(["text", "directive"]);

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function repoHashPrefix(repoRoot: string): string {
  const hash = createHash("sha256").update(path.resolve(repoRoot)).digest("hex").slice(0, 10);
  return `manifest:${hash}:`;
}

function resolvePathStrict(inputPath: string, label: string, maxSymlinks = 32): string {
  const resolved = path.resolve(inputPath);
  const parsed = path.parse(resolved);
  const queue = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let current = parsed.root;
  let symlinkHops = 0;
  let seenMissing = false;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === ".") continue;
    if (seg === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, seg);
    if (seenMissing) {
      current = next;
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        seenMissing = true;
        current = next;
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${label} cannot be resolved safely (${next}): ${message}`);
    }
    if (stat.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > maxSymlinks) {
        throw new Error(`${label} exceeded symlink resolution limit (${maxSymlinks}): ${inputPath}`);
      }
      const linkTarget = fs.readlinkSync(next);
      const resolvedTarget = path.isAbsolute(linkTarget)
        ? path.resolve(linkTarget)
        : path.resolve(current, linkTarget);
      const targetParsed = path.parse(resolvedTarget);
      const targetSegs = resolvedTarget.slice(targetParsed.root.length).split(path.sep).filter(Boolean);
      current = targetParsed.root;
      queue.unshift(...targetSegs);
      seenMissing = false;
      continue;
    }
    current = next;
  }
  return current;
}

function assertContainedPath(repoRoot: string, rawPath: string, label: string): string {
  const resolvedRepo = path.resolve(repoRoot);
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(resolvedRepo, rawPath);
  const rel = path.relative(resolvedRepo, candidate);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes repository root (${resolvedRepo}): ${rawPath}`);
  }
  const realRepo = resolvePathStrict(resolvedRepo, `${label} repository root`);
  const realCandidate = resolvePathStrict(candidate, label);
  const realRel = path.relative(realRepo, realCandidate);
  if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    throw new Error(`${label} resolves outside repository root (${resolvedRepo}): ${rawPath}`);
  }
  return candidate;
}

function assertSafeSecuritySurface(value: unknown, label: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const obj = value as Record<string, unknown>;
  for (const key of ["verifySandbox", "verifyAllowNetwork", "verifyEnvAllowlist"]) {
    if (key in obj && obj[key] !== undefined) {
      throw new Error(`${label} cannot override security setting "${key}"`);
    }
  }
  if ("protectTests" in obj && (obj.protectTests === "off" || obj.protectTests === false)) {
    throw new Error(`${label} cannot disable protectTests`);
  }
  if ("verifyAfterMerge" in obj && obj.verifyAfterMerge === false) {
    throw new Error(`${label} cannot disable verifyAfterMerge`);
  }
  for (const nestedKey of ["verify", "autoMerge"] as const) {
    const nested = obj[nestedKey];
    if (typeof nested !== "object" || nested === null || Array.isArray(nested)) continue;
    const nestedObj = nested as Record<string, unknown>;
    if (nestedKey === "verify") {
      for (const forbidden of ["sandbox", "allowNetwork", "envAllowlist"]) {
        if (forbidden in nestedObj && nestedObj[forbidden] !== undefined) {
          throw new Error(`${label}.verify cannot set "${forbidden}"`);
        }
      }
    }
    if ("protectTests" in nestedObj && (nestedObj.protectTests === "off" || nestedObj.protectTests === false)) {
      throw new Error(`${label}.${nestedKey} cannot disable protectTests`);
    }
    if ("verifyAfterMerge" in nestedObj && nestedObj.verifyAfterMerge === false) {
      throw new Error(`${label}.${nestedKey} cannot disable verifyAfterMerge`);
    }
  }
}

function sanitizePayloadObject(rawPayload: unknown, label: string): Record<string, unknown> {
  const obj = asRecord(rawPayload, `${label}.payload`);
  assertSafeSecuritySurface(obj, `${label}.payload`);
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (STRIPPED_INTERNAL_KEYS.has(key)) continue;
    sanitized[key] = structuredClone(value);
  }
  return sanitized;
}

function parseBreakerLimits(raw: unknown, label: string): DaemonFactoryBreakerLimits | undefined {
  if (raw === undefined) return undefined;
  const obj = asRecord(raw, `${label}.limits`);
  const out: DaemonFactoryBreakerLimits = {};
  for (const key of [
    "maxConsecutiveFailures",
    "maxWindowSpendUsd",
    "spendWindowMs",
    "maxTriggersPerWindow",
    "triggerWindowMs",
    "cooldownMs",
  ] as const) {
    const val = obj[key];
    if (val === undefined) continue;
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      throw new Error(`${label}.limits.${key} must be a non-negative finite number`);
    }
    out[key] = val;
  }
  return out;
}

function readEntrySlug(entry: Record<string, unknown>, label: string): string {
  const rawId = typeof entry.id === "string" ? entry.id.trim() : undefined;
  const rawSlug = typeof entry.slug === "string" ? entry.slug.trim() : undefined;
  if (rawId && rawSlug && rawId !== rawSlug) {
    throw new Error(`${label} has mismatched id (${rawId}) and slug (${rawSlug})`);
  }
  const slug = rawId || rawSlug || "";
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(`${label} must have a valid slug matching ${SLUG_PATTERN.source}`);
  }
  return slug;
}

interface ParsedManifest {
  schedules: DaemonFactoryScheduleUpsertParams[];
  actors: DaemonFactoryActorUpsertParams[];
}

function parseScheduleEntry(
  rawEntry: unknown,
  index: number,
  prefix: string,
  repoRoot: string,
  seenSlugs: Set<string>,
): DaemonFactoryScheduleUpsertParams {
  const label = `schedules[${index}]`;
  const entry = asRecord(rawEntry, label);
  assertSafeSecuritySurface(entry, label);
  const slug = readEntrySlug(entry, label);
  if (seenSlugs.has(slug)) {
    throw new Error(`Duplicate manifest schedule slug: ${slug}`);
  }
  seenSlugs.add(slug);

  const kind = entry.kind;
  if (typeof kind !== "string" || !VALID_SCHEDULE_KINDS.has(kind as DaemonFactoryScheduleKind)) {
    throw new Error(`${label}.kind must be cron, interval, or once`);
  }
  const cronExpr = typeof entry.cronExpr === "string" ? entry.cronExpr.trim() : undefined;
  const intervalMs = typeof entry.intervalMs === "number" ? entry.intervalMs : undefined;
  const runAt = typeof entry.runAt === "number" ? entry.runAt : undefined;
  if (kind === "cron") {
    if (!cronExpr) throw new Error(`${label}.cronExpr is required for cron schedules`);
    validateCron(cronExpr);
  } else if (kind === "interval") {
    if (intervalMs === undefined || !Number.isFinite(intervalMs) || intervalMs < 50) {
      throw new Error(`${label}.intervalMs must be >= 50`);
    }
  } else if (runAt === undefined || !Number.isFinite(runAt)) {
    throw new Error(`${label}.runAt must be a finite epoch millisecond timestamp`);
  }

  const jobKind = (entry.jobKind ?? "prompt") as DaemonFactoryJobKind;
  if (typeof entry.jobKind !== "undefined" && (typeof entry.jobKind !== "string" || !VALID_JOB_KINDS.has(jobKind))) {
    throw new Error(`${label}.jobKind must be prompt, agent, or actor_turn`);
  }

  const rawPayload =
    entry.payload !== undefined
      ? entry.payload
      : {
          ...(typeof entry.prompt === "string" ? { prompt: entry.prompt } : {}),
          ...(typeof entry.task === "string" ? { task: entry.task } : {}),
          ...(typeof entry.actorId === "string" ? { actorId: entry.actorId } : {}),
          ...(typeof entry.message === "string" ? { message: entry.message } : {}),
        };
  const payload = sanitizePayloadObject(rawPayload, label);
  if (jobKind === "actor_turn") {
    if (typeof payload.actorId !== "string" || !payload.actorId.trim()) {
      throw new Error(`${label}.payload.actorId is required for actor_turn schedules`);
    }
    if (typeof payload.message !== "string") {
      throw new Error(`${label}.payload.message is required for actor_turn schedules`);
    }
  } else {
    const text =
      typeof payload.task === "string"
        ? payload.task
        : typeof payload.prompt === "string"
          ? payload.prompt
          : "";
    if (!text.trim()) {
      throw new Error(`${label}.payload requires a non-empty task or prompt`);
    }
  }

  const cwd =
    typeof entry.cwd === "string" && entry.cwd.trim()
      ? assertContainedPath(repoRoot, entry.cwd.trim(), `${label}.cwd`)
      : path.resolve(repoRoot);
  const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : slug;
  const pool = typeof entry.pool === "string" && entry.pool.trim() ? entry.pool.trim() : undefined;
  const priority =
    typeof entry.priority === "number" && Number.isFinite(entry.priority) ? Math.trunc(entry.priority) : undefined;
  const maxAttempts =
    typeof entry.maxAttempts === "number" && Number.isFinite(entry.maxAttempts)
      ? Math.max(1, Math.min(20, Math.trunc(entry.maxAttempts)))
      : undefined;
  const enabled = typeof entry.enabled === "boolean" ? entry.enabled : true;
  const limits = parseBreakerLimits(entry.limits, label);

  return {
    id: `${prefix}sched:${slug}`,
    name,
    kind: kind as DaemonFactoryScheduleKind,
    ...(cronExpr !== undefined ? { cronExpr } : {}),
    ...(intervalMs !== undefined ? { intervalMs: Math.trunc(intervalMs) } : {}),
    ...(runAt !== undefined ? { runAt: Math.trunc(runAt) } : {}),
    jobKind,
    payload,
    ...(pool !== undefined ? { pool } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    enabled,
    ...(limits !== undefined ? { limits } : {}),
    cwd,
  };
}

function parseActorEntry(
  rawEntry: unknown,
  index: number,
  prefix: string,
  repoRoot: string,
  seenSlugs: Set<string>,
): DaemonFactoryActorUpsertParams {
  const label = `actors[${index}]`;
  const entry = asRecord(rawEntry, label);
  assertSafeSecuritySurface(entry, label);
  const slug = readEntrySlug(entry, label);
  if (seenSlugs.has(slug)) {
    throw new Error(`Duplicate manifest actor slug: ${slug}`);
  }
  seenSlugs.add(slug);

  const defRaw = asRecord(entry.definition, `${label}.definition`);
  assertSafeSecuritySurface(defRaw, `${label}.definition`);
  if (typeof defRaw.instructions !== "string" || !defRaw.instructions.trim()) {
    throw new Error(`${label}.definition.instructions must be a non-empty string`);
  }
  const topics =
    defRaw.topics === undefined
      ? undefined
      : Array.isArray(defRaw.topics) && defRaw.topics.every((item) => typeof item === "string" && item.trim())
        ? defRaw.topics.map((item) => item.trim())
        : (() => {
            throw new Error(`${label}.definition.topics must be an array of non-empty strings`);
          })();
  const tools =
    defRaw.tools === undefined
      ? undefined
      : Array.isArray(defRaw.tools) && defRaw.tools.every((item) => typeof item === "string" && item.trim())
        ? defRaw.tools.map((item) => item.trim())
        : (() => {
            throw new Error(`${label}.definition.tools must be an array of non-empty strings`);
          })();

  if (
    defRaw.delivery !== undefined &&
    (typeof defRaw.delivery !== "string" || !VALID_DELIVERIES.has(defRaw.delivery))
  ) {
    throw new Error(`${label}.definition.delivery is invalid`);
  }
  if (
    defRaw.responseMode !== undefined &&
    (typeof defRaw.responseMode !== "string" || !VALID_RESPONSE_MODES.has(defRaw.responseMode))
  ) {
    throw new Error(`${label}.definition.responseMode is invalid`);
  }
  if (defRaw.thinking !== undefined && !isFabricThinking(defRaw.thinking)) {
    throw new Error(`${label}.definition.thinking is invalid`);
  }
  const thinking = defRaw.thinking !== undefined && isFabricThinking(defRaw.thinking) ? defRaw.thinking : undefined;
  const limits = parseBreakerLimits(defRaw.limits, `${label}.definition`);
  const definition: DaemonFactoryActorDefinition = {
    instructions: defRaw.instructions,
    ...(typeof defRaw.model === "string" && defRaw.model.trim() ? { model: defRaw.model.trim() } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(tools ? { tools } : {}),
    ...(topics ? { topics } : {}),
    ...(typeof defRaw.delivery === "string"
      ? { delivery: defRaw.delivery as NonNullable<DaemonFactoryActorDefinition["delivery"]> }
      : {}),
    ...(typeof defRaw.responseMode === "string"
      ? { responseMode: defRaw.responseMode as NonNullable<DaemonFactoryActorDefinition["responseMode"]> }
      : {}),
    ...(typeof defRaw.triggerTurn === "boolean" ? { triggerTurn: defRaw.triggerTurn } : {}),
    ...(typeof defRaw.coalesce === "boolean" ? { coalesce: defRaw.coalesce } : {}),
    ...(typeof defRaw.timeoutMs === "number" && Number.isFinite(defRaw.timeoutMs)
      ? { timeoutMs: Math.max(1_000, Math.trunc(defRaw.timeoutMs)) }
      : {}),
    ...(typeof defRaw.extensions === "boolean" ? { extensions: defRaw.extensions } : {}),
    ...(typeof defRaw.maxTurns === "number" && Number.isFinite(defRaw.maxTurns)
      ? { maxTurns: Math.max(1, Math.trunc(defRaw.maxTurns)) }
      : {}),
    ...(limits ? { limits } : {}),
  };

  const cwd =
    typeof entry.cwd === "string" && entry.cwd.trim()
      ? assertContainedPath(repoRoot, entry.cwd.trim(), `${label}.cwd`)
      : path.resolve(repoRoot);
  const meshRoot =
    typeof entry.meshRoot === "string" && entry.meshRoot.trim()
      ? assertContainedPath(repoRoot, entry.meshRoot.trim(), `${label}.meshRoot`)
      : undefined;
  const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : slug;
  const enabled = typeof entry.enabled === "boolean" ? entry.enabled : true;

  return {
    id: `${prefix}actor:${slug}`,
    name,
    cwd,
    ...(meshRoot !== undefined ? { meshRoot } : {}),
    definition,
    enabled,
  };
}

function parseFactoryManifest(rawText: string, repoRoot: string): ParsedManifest {
  const rootObj = asRecord(JSON.parse(rawText), ".pi/factory.json");
  for (const key of Object.keys(rootObj)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`Unknown top-level field in .pi/factory.json: ${key}`);
    }
  }
  if (rootObj.version !== 1) {
    throw new Error(`.pi/factory.json version must be 1 (got ${JSON.stringify(rootObj.version)})`);
  }

  const prefix = repoHashPrefix(repoRoot);
  const schedules: DaemonFactoryScheduleUpsertParams[] = [];
  if (rootObj.schedules !== undefined) {
    if (!Array.isArray(rootObj.schedules)) {
      throw new Error(".pi/factory.json schedules must be an array");
    }
    const seen = new Set<string>();
    for (let i = 0; i < rootObj.schedules.length; i += 1) {
      schedules.push(parseScheduleEntry(rootObj.schedules[i], i, prefix, repoRoot, seen));
    }
  }

  const actors: DaemonFactoryActorUpsertParams[] = [];
  if (rootObj.actors !== undefined) {
    if (!Array.isArray(rootObj.actors)) {
      throw new Error(".pi/factory.json actors must be an array");
    }
    const seen = new Set<string>();
    for (let i = 0; i < rootObj.actors.length; i += 1) {
      actors.push(parseActorEntry(rootObj.actors[i], i, prefix, repoRoot, seen));
    }
  }

  return { schedules, actors };
}

/**
 * Remove all manifest-owned schedules and actors belonging to `repoRoot`
 * without altering any manually configured schedules or actors.
 */
export function removeRepoManifestEntries(
  store: DaemonFactoryStore,
  repoRoot: string,
  options: { onActorRemoved?: (actorId: string) => void } = {},
): { schedulesRemoved: number; actorsRemoved: number } {
  const prefix = repoHashPrefix(repoRoot);
  let schedulesRemoved = 0;
  for (const sched of store.listSchedules()) {
    if (!sched.id.startsWith(prefix)) continue;
    if (store.deleteSchedule(sched.id)) schedulesRemoved += 1;
  }
  let actorsRemoved = 0;
  for (const actor of store.listActors()) {
    if (!actor.id.startsWith(prefix)) continue;
    const removed = store.deleteActor(actor.id);
    if (removed) {
      actorsRemoved += 1;
      options.onActorRemoved?.(removed.id);
    }
  }
  return { schedulesRemoved, actorsRemoved };
}

/**
 * Reconcile `<repoRoot>/.pi/factory.json` against `factory_schedules` and
 * `factory_actors`. Validation is fail-closed: invalid manifests record
 * `lastError` on the repo row without deleting existing valid entries.
 */
export function reconcileRepoManifest(
  store: DaemonFactoryStore,
  repoRoot: string,
  options: { now?: number; onActorRemoved?: (actorId: string) => void } = {},
): DaemonFactoryRepoSyncResult {
  const resolvedRoot = path.resolve(repoRoot);
  const now = options.now ?? Date.now();
  const manifestPath = path.join(resolvedRoot, MANIFEST_REL_PATH);

  try {
    assertContainedPath(resolvedRoot, MANIFEST_REL_PATH, ".pi/factory.json");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.upsertRepo(resolvedRoot, { lastError: message }, now);
    return {
      repoRoot: resolvedRoot,
      synced: false,
      schedulesUpserted: 0,
      schedulesRemoved: 0,
      actorsUpserted: 0,
      actorsRemoved: 0,
      error: message,
    };
  }

  let manifestMissing = false;
  try {
    fs.lstatSync(manifestPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      manifestMissing = true;
    }
  }

  if (manifestMissing) {
    const removed = removeRepoManifestEntries(
      store,
      resolvedRoot,
      options.onActorRemoved ? { onActorRemoved: options.onActorRemoved } : {},
    );
    store.upsertRepo(
      resolvedRoot,
      {
        manifestHash: null,
        lastSyncedAt: now,
        lastError: null,
      },
      now,
    );
    return {
      repoRoot: resolvedRoot,
      synced: true,
      ...(removed.schedulesRemoved === 0 && removed.actorsRemoved === 0 ? { skipped: true } : {}),
      schedulesUpserted: 0,
      schedulesRemoved: removed.schedulesRemoved,
      actorsUpserted: 0,
      actorsRemoved: removed.actorsRemoved,
    };
  }

  let parsed: ParsedManifest;
  let manifestHash: string;
  try {
    const rawBytes = fs.readFileSync(manifestPath);
    manifestHash = createHash("sha256").update(rawBytes).digest("hex");
    parsed = parseFactoryManifest(rawBytes.toString("utf8"), resolvedRoot);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.upsertRepo(resolvedRoot, { lastError: message }, now);
    return {
      repoRoot: resolvedRoot,
      synced: false,
      schedulesUpserted: 0,
      schedulesRemoved: 0,
      actorsUpserted: 0,
      actorsRemoved: 0,
      error: message,
    };
  }

  const prefix = repoHashPrefix(resolvedRoot);
  const desiredScheduleIds = new Set(parsed.schedules.map((s) => s.id!));
  const desiredActorIds = new Set(parsed.actors.map((a) => a.id!));

  let schedulesRemoved = 0;
  for (const sched of store.listSchedules()) {
    if (sched.id.startsWith(prefix) && !desiredScheduleIds.has(sched.id)) {
      if (store.deleteSchedule(sched.id)) schedulesRemoved += 1;
    }
  }
  for (const sched of parsed.schedules) {
    store.upsertSchedule(sched, now);
  }

  let actorsRemoved = 0;
  for (const actor of store.listActors()) {
    if (actor.id.startsWith(prefix) && !desiredActorIds.has(actor.id)) {
      const removed = store.deleteActor(actor.id);
      if (removed) {
        actorsRemoved += 1;
        options.onActorRemoved?.(removed.id);
      }
    }
  }
  for (const actor of parsed.actors) {
    store.upsertActor(actor, now);
  }

  store.upsertRepo(
    resolvedRoot,
    {
      manifestHash,
      lastSyncedAt: now,
      lastError: null,
    },
    now,
  );

  return {
    repoRoot: resolvedRoot,
    synced: true,
    schedulesUpserted: parsed.schedules.length,
    schedulesRemoved,
    actorsUpserted: parsed.actors.length,
    actorsRemoved,
  };
}
