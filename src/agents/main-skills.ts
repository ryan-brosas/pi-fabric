import { resolveChildSkills, sessionSkills } from "./child-skills.js";

/**
 * Main skill preload: the `skills.preload` list in fabric.json. A root session
 * gets the named skills in full in its system prompt before its first turn,
 * rendered by the same code that renders a child's preloaded skills.
 *
 * First-use only (see lazyEntryPoints in scripts/build.mjs).
 */

export interface MainSkillsHost {
  /** Differs for each session and after a reload, so those read the files again. */
  sessionKey: string;
  names: readonly string[];
  commands: () => ReadonlyArray<{ name: string; source: string; sourceInfo?: { path?: string } }>;
  env: Readonly<Record<string, string | undefined>>;
  managedHost: boolean;
  warn: (message: string) => void;
}

/** Above this size the user is warned once; the block still loads in full. */
const WARN_BYTES = 32_000;

const UNKNOWN = "no skill with that name in this session";
const UNREADABLE = "the skill file could not be read";

const render = (host: MainSkillsHost, warn: (message: string) => void): string | undefined => {
  const skills = sessionSkills(host.commands());
  if (skills.length === 0) {
    warn("Fabric skills.preload loaded nothing: this session has no skills.");
    return undefined;
  }
  const known = new Set(skills.map((skill) => skill.name));
  let heading: string | undefined;
  const blocks: string[] = [];
  const notices: string[] = [];
  for (const name of new Set(host.names)) {
    // One optional entry per call: a miss is skipped, never thrown, and the
    // text is the block a child gets for the same skill.
    const loaded = known.has(name)
      ? resolveChildSkills({ preload: [{ name, required: false }], inherit: false }, skills, () => {}).preload
      : undefined;
    if (loaded === undefined) {
      const reason = known.has(name) ? UNREADABLE : UNKNOWN;
      const quoted = JSON.stringify(name);
      notices.push(`Skill ${quoted} is listed in skills.preload and did not load: ${reason}. Tell the user before you start work.`);
      warn(`Fabric skills.preload did not load skill ${quoted}: ${reason}.`);
      continue;
    }
    const start = loaded.indexOf("<skill ");
    heading ??= loaded.slice(0, start).trimEnd();
    blocks.push(loaded.slice(start));
  }
  const block = [...(blocks.length > 0 ? [heading!, ...blocks] : []), ...notices].join("\n\n");
  const bytes = Buffer.byteLength(block, "utf8");
  if (bytes > WARN_BYTES) {
    warn(`Fabric skills.preload adds ${bytes.toLocaleString("en-US")} bytes to every request, above the ${WARN_BYTES.toLocaleString("en-US")} byte warning size.`);
  }
  return block;
};

/** Frozen blocks by session and list. The map is bounded, so memory does not grow. */
const MAX_FROZEN = 8;
const frozen = new Map<string, string | undefined>();

/**
 * The preload block for this root session, or undefined when there is nothing
 * to add. Never throws. The first call for a sessionKey and list reads the
 * files and freezes the result; later calls return the same bytes. A config
 * reload that changes the list mid-session renders the new list once.
 */
export const mainSkillsPreload = (host: MainSkillsHost): string | undefined => {
  if (host.names.length === 0 || host.managedHost || host.env.PI_FABRIC_PARENT_RUN || host.env.PI_FABRIC_ACTOR_ID) {
    return undefined;
  }
  const key = JSON.stringify([host.sessionKey, ...host.names]);
  if (frozen.has(key)) return frozen.get(key);
  const warn = (message: string): void => {
    try {
      host.warn(message);
    } catch {
      // A failed warning must not cost the session its prompt.
    }
  };
  let block: string | undefined;
  try {
    block = render(host, warn);
  } catch (error) {
    warn(`Fabric skills.preload loaded nothing: ${error instanceof Error ? error.message : String(error)}`);
  }
  frozen.set(key, block);
  if (frozen.size > MAX_FROZEN) {
    const oldest = frozen.keys().next().value;
    if (oldest !== undefined) frozen.delete(oldest);
  }
  return block;
};
