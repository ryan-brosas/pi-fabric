/**
 * Unified `skills` config (`preload` for root sessions, named `packs` for
 * factory/daemon runs) and fail-closed factory `skills` selector normalization.
 *
 * Pure: this module has zero runtime imports (see `src/config.ts` startup graph).
 */
export const MAX_PRELOAD_SKILLS = 8;
export const MAX_PACK_PRELOAD_SKILLS = 16;
export const SKILL_PACK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type FabricSkillEntryConfig = string | { name: string; required?: boolean };

interface NormalizedFabricSkillEntry {
  name: string;
  required: boolean;
}

export interface FabricSkillPack {
  preload: FabricSkillEntryConfig[];
  inherit: boolean;
}

type FabricSkillSelectionObject = {
  pack?: string;
  preload?: readonly FabricSkillEntryConfig[];
  inherit?: boolean;
};

export type FabricSkillSelectionInput =
  | false
  | string
  | readonly FabricSkillEntryConfig[]
  | FabricSkillSelectionObject;

export interface FabricMainSkillsConfig {
  preload: string[];
  packs?: Record<string, FabricSkillPack>;
}

export interface ExpandedSkillSelection {
  preload: NormalizedFabricSkillEntry[];
  inherit: boolean;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const assertValidSkillName = (raw: unknown, label: string): string => {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new Error(`Invalid ${label}: expected a skill name`);
  // Names only: a path would bypass discovered skill roots.
  if (/[\\/]/.test(name)) {
    throw new Error(`${label} ${JSON.stringify(name)} is a path; give the skill's name`);
  }
  return name;
};

const assertValidPackName = (name: string, label: string): string => {
  if (!SKILL_PACK_NAME_RE.test(name) || RESERVED_KEYS.has(name)) {
    throw new Error(`Invalid skill pack name ${JSON.stringify(name)} in ${label}`);
  }
  return name;
};

const normalizeEntryList = (
  rawList: unknown,
  label: string,
  maxEntries: number,
): FabricSkillEntryConfig[] => {
  if (!Array.isArray(rawList)) throw new Error(`${label} must be a list of skill entries`);
  if (rawList.length > maxEntries) {
    throw new Error(`${label} must list at most ${maxEntries} skills`);
  }
  return rawList.map((raw, index) => {
    const entryLabel = `${label}[${index}]`;
    if (typeof raw === "string") {
      return assertValidSkillName(raw, entryLabel);
    }
    if (isPlainObject(raw)) {
      const { name, required, ...unknown } = raw;
      const [extra] = Object.keys(unknown);
      if (extra !== undefined) {
        throw new Error(`Unknown key ${entryLabel}.${extra}; expected name or required`);
      }
      if (required !== undefined && typeof required !== "boolean") {
        throw new Error(`${entryLabel}.required must be true or false`);
      }
      const cleanName = assertValidSkillName(name, `${entryLabel}.name`);
      return required === false ? { name: cleanName, required: false } : cleanName;
    }
    throw new Error(`Invalid ${entryLabel}: expected a skill name or { name, required? }`);
  });
};

const normalizePackEntry = (rawPack: unknown, packName: string): FabricSkillPack => {
  const label = `skills.packs.${packName}`;
  if (Array.isArray(rawPack)) {
    return {
      preload: normalizeEntryList(rawPack, label, MAX_PACK_PRELOAD_SKILLS),
      inherit: false,
    };
  }
  if (!isPlainObject(rawPack)) {
    throw new Error(`${label} must be a skill list or { preload?, inherit? }`);
  }
  const { preload = [], inherit = false, ...unknown } = rawPack;
  const [extra] = Object.keys(unknown);
  if (extra !== undefined) {
    throw new Error(`Unknown key ${label}.${extra}; expected preload or inherit`);
  }
  if (typeof inherit !== "boolean") {
    throw new Error(`${label}.inherit must be true or false`);
  }
  return {
    preload: normalizeEntryList(preload, `${label}.preload`, MAX_PACK_PRELOAD_SKILLS),
    inherit,
  };
};

/** Parse `skills` in `fabric.json`. Malformed values fail closed, never drop silently. */
export const mainSkillsConfigValue = (value: unknown): FabricMainSkillsConfig => {
  if (value === undefined) return { preload: [] };
  if (!isPlainObject(value)) {
    throw new Error("skills must be an object such as { preload: [\"skill-name\"] }");
  }
  const { preload = [], packs, ...unknown } = value;
  const [extra] = Object.keys(unknown);
  if (extra !== undefined) {
    throw new Error(`Unknown key skills.${extra}; skills accepts preload and packs`);
  }
  if (!Array.isArray(preload)) throw new Error("skills.preload must be a list of skill names");
  if (preload.length > MAX_PRELOAD_SKILLS) {
    throw new Error(`skills.preload must list at most ${MAX_PRELOAD_SKILLS} skill names`);
  }
  const normalizedPreload = preload.map((entry: unknown, index) =>
    assertValidSkillName(entry, `skills.preload[${index}]`),
  );

  let normalizedPacks: Record<string, FabricSkillPack> | undefined;
  if (packs !== undefined) {
    if (!isPlainObject(packs)) {
      throw new Error("skills.packs must be an object mapping pack names to pack definitions");
    }
    normalizedPacks = {};
    for (const [rawPackName, rawPack] of Object.entries(packs)) {
      const packName = assertValidPackName(rawPackName, "skills.packs");
      normalizedPacks[packName] = normalizePackEntry(rawPack, packName);
    }
  }

  return {
    preload: normalizedPreload,
    ...(normalizedPacks !== undefined ? { packs: normalizedPacks } : {}),
  };
};

/**
 * Validate and normalize a factory `skills` selector (`false`, `"@pack"`, an
 * array of skill entries, or `{ pack?, preload?, inherit? }`).
 */
export const sanitizeFactorySkillsInput = (
  value: unknown,
  label = "skills",
): FabricSkillSelectionInput | undefined => {
  if (value === undefined) return undefined;
  if (value === false) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("@") || !SKILL_PACK_NAME_RE.test(trimmed.slice(1)) || RESERVED_KEYS.has(trimmed.slice(1))) {
      throw new Error(
        `${label} must be false, "@<pack>", an array of skill names, or { pack?, preload?, inherit? }`,
      );
    }
    return trimmed;
  }
  if (Array.isArray(value)) {
    return normalizeEntryList(value, label, MAX_PACK_PRELOAD_SKILLS);
  }
  if (isPlainObject(value)) {
    const { pack, preload, inherit, ...unknown } = value;
    const [extra] = Object.keys(unknown);
    if (extra !== undefined) {
      throw new Error(`Unknown key ${label}.${extra}; expected pack, preload, or inherit`);
    }
    if (pack === undefined && preload === undefined && inherit === undefined) {
      throw new Error(`${label} object must specify at least one of pack, preload, or inherit`);
    }
    let cleanPack: string | undefined;
    if (pack !== undefined) {
      if (typeof pack !== "string") {
        throw new Error(`${label}.pack must be a pack name string`);
      }
      cleanPack = assertValidPackName(pack.trim(), `${label}.pack`);
    }
    const cleanPreload =
      preload !== undefined
        ? normalizeEntryList(preload, `${label}.preload`, MAX_PACK_PRELOAD_SKILLS)
        : undefined;
    if (inherit !== undefined && typeof inherit !== "boolean") {
      throw new Error(`${label}.inherit must be true or false`);
    }
    return {
      ...(cleanPack !== undefined ? { pack: cleanPack } : {}),
      ...(cleanPreload !== undefined ? { preload: cleanPreload } : {}),
      ...(typeof inherit === "boolean" ? { inherit } : {}),
    };
  }
  throw new Error(
    `${label} must be false, "@<pack>", an array of skill names, or { pack?, preload?, inherit? }`,
  );
};

/** Extract referenced pack name from `"@<pack>"` or `{ pack: "<pack>" }`, if any. */
const extractSkillPackName = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.startsWith("@") && trimmed.length > 1 ? trimmed.slice(1) : undefined;
  }
  if (isPlainObject(value) && typeof value.pack === "string") {
    const trimmed = value.pack.trim();
    return trimmed || undefined;
  }
  return undefined;
};

/** Fail closed when a validated skill selector references an unknown pack. */
export const assertKnownSkillPack = (
  value: unknown,
  knownPacks: ReadonlySet<string> | undefined,
  label = "skills",
): void => {
  const packName = extractSkillPackName(value);
  if (!packName || knownPacks === undefined) return;
  if (!knownPacks.has(packName)) {
    throw new Error(`Unknown skill pack "${packName}" in ${label}`);
  }
};

const toNormalizedEntries = (entries: readonly FabricSkillEntryConfig[]): NormalizedFabricSkillEntry[] =>
  entries.map((entry) =>
    typeof entry === "string"
      ? { name: entry, required: true }
      : { name: entry.name, required: entry.required !== false },
  );

const mergePackAndExplicitEntries = (
  packEntries: readonly FabricSkillEntryConfig[],
  explicitEntries: readonly FabricSkillEntryConfig[],
): NormalizedFabricSkillEntry[] => {
  const merged = new Map<string, NormalizedFabricSkillEntry>();
  for (const entry of toNormalizedEntries(packEntries)) {
    merged.set(entry.name, entry);
  }
  for (const entry of toNormalizedEntries(explicitEntries)) {
    // Explicit entry wins on duplicate name so a caller can override `required`.
    merged.set(entry.name, entry);
  }
  return [...merged.values()];
};

const isSkillArray = (value: unknown): value is readonly FabricSkillEntryConfig[] =>
  Array.isArray(value);

/**
 * Expand a sanitized or raw skill selector (`false`, `"@pack"`, array, or
 * `{ pack?, preload?, inherit? }`) into `{ preload, inherit }` against `packs`.
 */
export const expandSkillSelection = (
  value: unknown,
  packs?: Readonly<Record<string, FabricSkillPack>>,
): ExpandedSkillSelection | undefined => {
  const normalized = sanitizeFactorySkillsInput(value);
  if (normalized === undefined) return undefined;
  if (normalized === false) return { preload: [], inherit: false };
  if (isSkillArray(normalized)) {
    return { preload: toNormalizedEntries(normalized), inherit: true };
  }
  const obj: FabricSkillSelectionObject =
    typeof normalized === "string" ? { pack: normalized.slice(1) } : normalized;
  if (obj.pack !== undefined) {
    const packDef =
      packs && Object.hasOwn(packs, obj.pack) && !RESERVED_KEYS.has(obj.pack)
        ? packs[obj.pack]
        : undefined;
    if (!packDef) {
      throw new Error(`Unknown skill pack "${obj.pack}"`);
    }
    return {
      preload: mergePackAndExplicitEntries(packDef.preload, obj.preload ?? []),
      inherit: obj.inherit ?? packDef.inherit,
    };
  }
  return {
    preload: toNormalizedEntries(obj.preload ?? []),
    inherit: obj.inherit ?? true,
  };
};
