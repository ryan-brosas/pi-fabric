import fs from "node:fs";
import path from "node:path";
import {
  resolveChildSkills,
  type ChildSkillsLaunch,
  type ParentSkill,
} from "../agents/child-skills.js";
import { expandSkillSelection, type FabricSkillPack } from "../core/main-skills-config.js";
import {
  aliasThinking,
  resolveAliasFailoverTargets,
  resolvePiModelSelector,
  type FabricModelAliases,
  type FabricModelCandidate,
  type FabricModelUsage,
} from "../core/model-resolution.js";
import type { FabricThinking } from "../thinking.js";

export interface DaemonModelSelectionInput {
  selector: string;
  /** `"exact"` disables aliases, near-miss resolution, alias thinking and failover. */
  modelMatch?: "exact" | "fallback";
  explicitThinking?: FabricThinking;
  explicitFallbacks?: readonly string[];
  aliases: FabricModelAliases;
  available: readonly FabricModelCandidate[];
  lastUsed?: FabricModelUsage;
}

export interface DaemonModelSelection {
  model: string;
  thinking?: FabricThinking;
  fallbackModels: string[];
}

const keyOf = (model: FabricModelCandidate): string => `${model.provider}/${model.id}`;

/**
 * Resolve a daemon job's model selector to a canonical provider/id, its thinking level and the
 * ordered failover chain. Exact mode resolves strictly, with no alias thinking or failover.
 */
export const resolveDaemonModelSelection = (input: DaemonModelSelectionInput): DaemonModelSelection => {
  const selector = input.selector.trim();
  const exact = input.modelMatch === "exact";
  const resolved = resolvePiModelSelector(
    selector,
    { aliases: input.aliases, available: input.available, ...(input.lastUsed ? { lastUsed: input.lastUsed } : {}) },
    exact ? "exact" : undefined,
  );
  const model = keyOf(resolved);
  if (exact) {
    return { model, ...(input.explicitThinking ? { thinking: input.explicitThinking } : {}), fallbackModels: [] };
  }
  const thinking = input.explicitThinking ?? aliasThinking(input.aliases, selector);
  const chain = input.explicitFallbacks !== undefined
    ? input.explicitFallbacks.map((entry) => entry.trim()).filter(Boolean)
    : resolveAliasFailoverTargets(selector, { aliases: input.aliases, available: input.available }).map(keyOf);
  const seen = new Set<string>([model.toLowerCase()]);
  const fallbackModels: string[] = [];
  for (const entry of chain) {
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    fallbackModels.push(entry);
  }
  return { model, ...(thinking ? { thinking } : {}), fallbackModels };
};

/** Primary for attempt 0, then rotate through the fallbacks; attempts past the chain stay on the last one. */
export const pickAttemptModel = (
  primary: string,
  fallbacks: readonly string[] | undefined,
  attemptIndex: number,
): string => {
  const chain = fallbacks ?? [];
  const attempt = Number.isFinite(attemptIndex) ? Math.max(0, Math.floor(attemptIndex)) : 0;
  if (attempt === 0 || chain.length === 0) return primary;
  return chain[Math.min(attempt, chain.length) - 1]!;
};

const isFile = (target: string): boolean => {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
};

const isDirectory = (target: string): boolean => {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
};

/** Skills found at one root: a direct SKILL.md path, a root holding SKILL.md, else each child directory that does. */
const skillsAt = (root: string): ParentSkill[] => {
  if (isFile(root) && path.basename(root) === "SKILL.md") {
    return [{ name: path.basename(path.dirname(root)), filePath: root }];
  }
  const direct = path.join(root, "SKILL.md");
  if (isFile(direct)) return [{ name: path.basename(root), filePath: direct }];
  if (!isDirectory(root)) return [];
  const found: ParentSkill[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(root).sort();
  } catch {
    return [];
  }
  for (const entry of entries) {
    const filePath = path.join(root, entry, "SKILL.md");
    if (isFile(filePath)) found.push({ name: entry, filePath });
  }
  return found;
};

export interface DaemonChildSkillsInput {
  skills: unknown;
  packs?: Readonly<Record<string, FabricSkillPack>>;
  skillPaths?: readonly string[];
  cwd: string;
  agentDir?: string;
  /** Optional home directory scanned for `<homeDir>/.agents/skills`; omit in isolated unit tests. */
  homeDir?: string;
  warn?: (message: string) => void;
}

/**
 * Resolve a job's or actor's `skills` selector against Pi-native roots the daemon sees:
 * `<cwd>/.pi/skills`, `<cwd>/.agents/skills`, `<agentDir>/skills`, `<homeDir>/.agents/skills`,
 * and bridged extension `skillPaths`. The first skill of a name wins. Returns undefined when no
 * `skills` option was given; an unknown pack or missing required skill throws before launch.
 */
export const resolveDaemonChildSkills = (input: DaemonChildSkillsInput): ChildSkillsLaunch | undefined => {
  const selection = expandSkillSelection(input.skills, input.packs);
  if (!selection) return undefined;
  const rawRoots = [
    path.join(input.cwd, ".pi", "skills"),
    path.join(input.cwd, ".agents", "skills"),
    ...(input.agentDir ? [path.join(input.agentDir, "skills")] : []),
    ...(input.homeDir ? [path.join(input.homeDir, ".agents", "skills")] : []),
    ...(input.skillPaths ?? []).map((entry) => path.resolve(input.cwd, entry)),
  ];
  const seenRoots = new Set<string>();
  const discovered: ParentSkill[] = [];
  for (const root of rawRoots) {
    const resolved = path.resolve(root);
    if (seenRoots.has(resolved)) continue;
    seenRoots.add(resolved);
    discovered.push(...skillsAt(resolved));
  }
  return resolveChildSkills(selection, discovered, input.warn ?? (() => undefined));
};
