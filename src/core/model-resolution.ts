import type { FabricThinking } from "../thinking.js";
import { PROVIDER_MODEL_RE, normalizeModelAliases, type FabricModelAliases } from "./model-aliases.js";

export { normalizeModelAliases };
export type { FabricModelAlias, FabricModelAliases } from "./model-aliases.js";

/** How a Pi `model` selector is matched. Omitted keeps alias, closest and fuzzy resolution. */
export type FabricModelMatch = "exact";

export const EXACT_MODEL_FORM_ERROR =
  'modelMatch "exact" requires model in provider/id form, as listed by agents.models({ runner: "pi" }).';
export const EXACT_MODEL_RUNNER_ERROR =
  'modelMatch "exact" is supported only by the pi and pi-durable runners.';

/** Minimal model view needed for resolution; satisfied by pi Model entries. */
export interface FabricModelCandidate {
  provider: string;
  id: string;
  name?: string;
}

export type FabricModelResolution =
  | { kind: "resolved"; model: FabricModelCandidate; via?: string }
  | { kind: "already-active"; model: FabricModelCandidate }
  | { kind: "ambiguous"; query: string; candidates: FabricModelCandidate[] }
  | { kind: "not-found"; query: string; tried?: string[] };

/** Markers reported in `via` when an inexact selector is fuzzy-resolved. */
export const FUZZY_RESOLUTION_MARKERS = ["closest", "recent", "latest"] as const;

const modelKey = (model: FabricModelCandidate): string => `${model.provider}/${model.id}`;

const sameModel = (
  left: FabricModelCandidate,
  right: FabricModelCandidate | undefined,
): boolean =>
  right !== undefined &&
  left.provider.toLowerCase() === right.provider.toLowerCase() &&
  left.id.toLowerCase() === right.id.toLowerCase();

/**
 * Default thinking level configured for a selector that names an alias, or
 * undefined when the selector is not an alias or carries no level.
 */
export const aliasThinking = (
  aliases: FabricModelAliases | undefined,
  selector: string,
): FabricThinking | undefined => {
  if (!aliases) return undefined;
  const query = selector.trim().toLowerCase();
  if (!query) return undefined;
  const key = Object.keys(aliases).find((name) => name.toLowerCase() === query);
  return key === undefined ? undefined : aliases[key]?.thinking;
};

const FUZZY_MIN_QUERY_LENGTH = 4;
const FUZZY_LEVENSHTEIN_MIN_RATIO = 0.55;

/**
 * Span covered when every character of `needle` appears in `haystack` in
 * order (first to last matched index), or Infinity when it does not. A tight
 * span keeps abbreviated selectors honest: "gmni" spans 6 chars in
 * "gemini-2.5-pro" but 10 in "gpt-5-mini", so only the former reads as the
 * same token with letters dropped.
 */
const subsequenceSpan = (needle: string, haystack: string): number => {
  let index = 0;
  let first = -1;
  let last = -1;
  for (let i = 0; i < haystack.length && index < needle.length; i += 1) {
    if (haystack[i] === needle[index]) {
      if (first === -1) first = i;
      last = i;
      index += 1;
    }
  }
  return index === needle.length ? last - first + 1 : Number.POSITIVE_INFINITY;
};

/** Normalized Levenshtein similarity in [0, 1]; 1 means identical. */
const levenshteinRatio = (left: string, right: string): number => {
  if (left === right) return 1;
  if (left.length === 0 || right.length === 0) return 0;
  let previous = Array.from({ length: right.length + 1 }, (_, column) => column);
  for (let i = 0; i < left.length; i += 1) {
    const current: number[] = [i + 1];
    for (let j = 0; j < right.length; j += 1) {
      current.push(Math.min(
        previous[j]! + 1,
        current[j]! + 1,
        previous[j]! + (left[i] === right[j] ? 0 : 1),
      ));
    }
    previous = current;
  }
  return 1 - previous[right.length]! / Math.max(left.length, right.length);
};

/**
 * Closeness score for an inexact selector against one candidate. Tiered so a
 * substring hit always outranks a subsequence hit, which always outranks a
 * typo-level Levenshtein resemblance; coverage bonuses reward selectors that
 * span most of the target id name. Zero means no resemblance at all.
 */
const closenessScore = (query: string, model: FabricModelCandidate): number => {
  const id = model.id.toLowerCase();
  const name = model.name?.toLowerCase();
  if (id.startsWith(query)) return 60 + (query.length / id.length) * 20;
  if (id.includes(query)) return 50 + (query.length / id.length) * 15;
  if (name?.startsWith(query) === true) return 45 + (query.length / name.length) * 15;
  if (name?.includes(query) === true) return 40 + (query.length / name.length) * 10;
  if (model.provider.toLowerCase().includes(query)) return 25;
  if (
    query.length >= 3 &&
    query[0] === id[0] &&
    subsequenceSpan(query, id) <= query.length + 2
  ) {
    return 18 + (query.length / id.length) * 6;
  }
  if (query.length >= FUZZY_MIN_QUERY_LENGTH) {
    const idRatio = levenshteinRatio(query, id);
    if (idRatio >= FUZZY_LEVENSHTEIN_MIN_RATIO) return 8 + idRatio * 10;
    if (name !== undefined) {
      const nameRatio = levenshteinRatio(query, name);
      if (nameRatio >= FUZZY_LEVENSHTEIN_MIN_RATIO) return 6 + nameRatio * 8;
    }
  }
  return 0;
};

export type FabricModelUsage = Record<string, number>;

/**
 * Pick the closest candidate for an inexact selector. Ranking is closeness
 * first; equal-closeness ties fall to the most recently used model (recency
 * timestamps such as pi-model-sort's extensions/pi-model-sort.json under the
 * agent dir, keyed by provider/id), then to the highest-sorting key, mirroring
 * pi's convention that the newest alias/versioned id sorts last.
 */
const pickClosestCandidate = (
  query: string,
  pool: readonly FabricModelCandidate[],
  lastUsed: FabricModelUsage | undefined,
): { model: FabricModelCandidate; via: "closest" | "recent" | "latest" } | undefined => {
  const usage: FabricModelUsage = {};
  for (const [key, value] of Object.entries(lastUsed ?? {})) {
    usage[key.toLowerCase()] = value;
  }
  const recency = (model: FabricModelCandidate): number =>
    usage[`${model.provider}/${model.id}`.toLowerCase()] ?? 0;
  let best: FabricModelCandidate | undefined;
  let bestScore = 0;
  let tied = false;
  for (const model of pool) {
    const score = closenessScore(query, model);
    if (score <= 0) continue;
    if (best === undefined || score > bestScore) {
      best = model;
      bestScore = score;
      tied = false;
      continue;
    }
    if (score === bestScore) {
      tied = true;
      const bestRecent = recency(best);
      const nextRecent = recency(model);
      if (nextRecent > bestRecent || (nextRecent === bestRecent && modelKey(model) > modelKey(best))) {
        best = model;
      }
    }
  }
  if (best === undefined) return undefined;
  const runnersUp = pool.filter(
    (model) => model !== best && closenessScore(query, model) === bestScore,
  );
  const wonOnRecency = tied
    && runnersUp.some((model) => recency(model) !== recency(best));
  return {
    model: best,
    via: !tied ? "closest" : wonOnRecency ? "recent" : "latest",
  };
};

/**
 * Resolve a model selector against aliases and the available (authenticated)
 * registry. Order: alias lookup first so a configured name always wins, then
 * exact provider/id, exact id, then fuzzy selection. A lone partial match is
 * returned directly; broader candidate pools are ranked by closeness, with
 * equal-closeness ties falling to the most recently used model (when usage
 * timestamps are supplied, e.g. from pi-model-sort) and then to the
 * highest-sorting key, mirroring pi's newest-alias convention. Only a pool
 * with no resemblance at all stays not-found; `ambiguous` is retained for
 * defensive completeness but the ranker always produces a deterministic pick.
 */
export const resolveFabricModel = (
  query: string,
  options: {
    aliases: FabricModelAliases;
    available: readonly FabricModelCandidate[];
    current?: FabricModelCandidate;
    provider?: string;
    lastUsed?: FabricModelUsage;
  },
): FabricModelResolution => {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return { kind: "not-found", query };
  const providerFilter = options.provider?.trim().toLowerCase();
  const available = providerFilter
    ? options.available.filter((model) => model.provider.toLowerCase() === providerFilter)
    : [...options.available];
  if (available.length === 0) return { kind: "not-found", query };

  const aliasKey = Object.keys(options.aliases).find(
    (key) => key.toLowerCase() === normalized,
  );
  const tried: string[] = [];
  if (aliasKey !== undefined) {
    const chain = options.aliases[aliasKey]?.targets ?? [];
    for (const target of chain) {
      tried.push(target);
      const separator = target.indexOf("/");
      const provider = target.slice(0, separator);
      const id = target.slice(separator + 1);
      const match = available.find(
        (model) =>
          model.provider.toLowerCase() === provider.toLowerCase() &&
          model.id.toLowerCase() === id.toLowerCase(),
      );
      if (match) {
        return sameModel(match, options.current)
          ? { kind: "already-active", model: match }
          : { kind: "resolved", model: match, via: aliasKey };
      }
    }
    return { kind: "not-found", query, tried };
  }

  const exact = available.find((model) => modelKey(model).toLowerCase() === normalized)
    ?? available.find((model) => model.id.toLowerCase() === normalized);
  if (exact) {
    return sameModel(exact, options.current)
      ? { kind: "already-active", model: exact }
      : { kind: "resolved", model: exact };
  }

  const candidates = available.filter(
    (model) =>
      model.id.toLowerCase().includes(normalized) ||
      (model.name !== undefined && model.name.toLowerCase().includes(normalized)) ||
      model.provider.toLowerCase().includes(normalized),
  );
  if (candidates.length === 1) {
    const match = candidates[0];
    if (match === undefined) return { kind: "not-found", query };
    return sameModel(match, options.current)
      ? { kind: "already-active", model: match }
      : { kind: "resolved", model: match };
  }
  const pool = candidates.length > 1 ? candidates : available;
  const picked = pickClosestCandidate(normalized, pool, options.lastUsed);
  if (picked) {
    return sameModel(picked.model, options.current)
      ? { kind: "already-active", model: picked.model }
      : { kind: "resolved", model: picked.model, via: picked.via };
  }
  if (candidates.length > 1) return { kind: "ambiguous", query, candidates };
  return { kind: "not-found", query };
};

/**
 * Resolve every available target in an alias's configured chain in priority order.
 * Returns `[]` when `query` does not match an alias.
 */
export const resolveAliasFailoverTargets = (
  query: string,
  options: {
    aliases: FabricModelAliases;
    available: readonly FabricModelCandidate[];
    exclude?: ReadonlySet<string>;
  },
): FabricModelCandidate[] => {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const aliasKey = Object.keys(options.aliases).find(
    (key) => key.toLowerCase() === normalized,
  );
  if (aliasKey === undefined) return [];
  const excluded = new Set(
    [...(options.exclude ?? [])].map((entry) => entry.trim().toLowerCase()),
  );
  const seen = new Set<string>();
  const targets: FabricModelCandidate[] = [];
  for (const target of options.aliases[aliasKey]?.targets ?? []) {
    const separator = target.indexOf("/");
    if (separator <= 0 || separator === target.length - 1) continue;
    const provider = target.slice(0, separator).toLowerCase();
    const id = target.slice(separator + 1).toLowerCase();
    const match = options.available.find(
      (model) =>
        model.provider.toLowerCase() === provider &&
        model.id.toLowerCase() === id,
    );
    if (!match) continue;
    const key = modelKey(match).toLowerCase();
    if (excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    targets.push(match);
  }
  return targets;
};

const unavailablePiModelError = (
  query: string,
  registryError: unknown,
  resolution?: Extract<FabricModelResolution, { kind: "ambiguous" | "not-found" }>,
): Error => {
  const detail = resolution?.kind === "not-found" && resolution.tried !== undefined
    ? ` Alias targets tried: ${resolution.tried.join(", ")}.`
    : resolution?.kind === "ambiguous"
      ? ` Visible matches: ${resolution.candidates.map(modelKey).join(", ")}.`
      : "";
  const registry = registryError === undefined
    ? ""
    : ` The model registry failed: ${registryError instanceof Error ? registryError.message : String(registryError)}.`;
  return new Error(
    `Model ${JSON.stringify(query)} is not available to this Pi session.${detail}${registry} ` +
      'Use agents.models({ runner: "pi" }) to list the models visible to this session.',
  );
};

/**
 * Resolve a Pi participant selector strictly within the execution owner's
 * visible registry. Provider-qualified selectors prefer exact IDs, then the
 * closest visible ID/name on that same provider. Aliases retain their ordered
 * exact-target policy; bare selectors retain normal Fabric fuzzy resolution.
 */
export const resolveAvailablePiModel = (
  selector: string,
  options: {
    aliases: FabricModelAliases;
    available: readonly FabricModelCandidate[];
    lastUsed?: FabricModelUsage;
    /** Why the visible set is empty, when reading the registry threw. */
    registryError?: unknown;
  },
): FabricModelCandidate => {
  const query = selector.trim();
  const alias = Object.keys(options.aliases).some(
    (name) => name.toLowerCase() === query.toLowerCase(),
  );
  if (PROVIDER_MODEL_RE.test(query) && !alias) {
    const exact = options.available.find(
      (model) => modelKey(model).toLowerCase() === query.toLowerCase(),
    );
    if (exact) return exact;
    // Recover near-miss IDs without crossing provider/auth boundaries.
    const separator = query.indexOf("/");
    const provider = query.slice(0, separator).toLowerCase();
    const closest = pickClosestCandidate(
      query.slice(separator + 1).toLowerCase(),
      options.available.filter((model) => model.provider.toLowerCase() === provider),
      options.lastUsed,
    )?.model;
    if (closest) return closest;
    throw unavailablePiModelError(query, options.registryError);
  }

  const resolution = resolveFabricModel(query, options);
  if (resolution.kind === "resolved" || resolution.kind === "already-active") {
    return resolution.model;
  }
  throw unavailablePiModelError(query, options.registryError, resolution);
};

/**
 * Resolve a Pi participant selector with no alias, closest-match or fuzzy step.
 * The selector must be a provider/id the visible registry lists. Matching keeps
 * the case-insensitive rule of every other exact lookup here (an identical
 * spelling is preferred), and the returned candidate carries the registry's own casing. Used when a request sets
 * `modelMatch: "exact"`, where a model that is not listed must be refused rather
 * than replaced by a different one.
 */
export const resolveExactAvailablePiModel = (
  selector: string,
  options: { available: readonly FabricModelCandidate[]; registryError?: unknown },
): FabricModelCandidate => {
  const query = selector.trim();
  if (!PROVIDER_MODEL_RE.test(query)) throw new Error(EXACT_MODEL_FORM_ERROR);
  // An identical spelling wins, so registry entries that differ only by case never trade places.
  const exact = options.available.find((model) => modelKey(model) === query)
    ?? options.available.find((model) => modelKey(model).toLowerCase() === query.toLowerCase());
  if (exact) return exact;
  throw unavailablePiModelError(query, options.registryError);
};

/** Resolve a Pi selector by the request's match mode; omitted keeps alias, closest and fuzzy resolution. */
export const resolvePiModelSelector = (
  selector: string,
  options: {
    aliases: FabricModelAliases;
    available: readonly FabricModelCandidate[];
    lastUsed?: FabricModelUsage;
    registryError?: unknown;
  },
  modelMatch?: FabricModelMatch,
): FabricModelCandidate =>
  modelMatch === "exact"
    ? resolveExactAvailablePiModel(selector, options)
    : resolveAvailablePiModel(selector, options);

/**
 * Structural checks for an exact-match request that need no model registry:
 * only Pi runners resolve against the Pi registry, and the model must be a
 * provider/id. Refusing a non-Pi runner is deliberate: its model string is
 * forwarded verbatim to a backend that may apply its own aliases, so forwarding
 * it could not honour "exactly this model".
 */
export const assertExactModelRequest = (request: {
  modelMatch?: unknown;
  runner: string;
  model?: unknown;
}): void => {
  if (request.modelMatch === undefined) return;
  if (request.modelMatch !== "exact") {
    throw new Error(`Invalid Fabric agent modelMatch: ${JSON.stringify(request.modelMatch)}`);
  }
  if (request.runner !== "pi" && request.runner !== "pi-durable") throw new Error(EXACT_MODEL_RUNNER_ERROR);
  if (typeof request.model !== "string" || !PROVIDER_MODEL_RE.test(request.model.trim())) {
    throw new Error(EXACT_MODEL_FORM_ERROR);
  }
};
