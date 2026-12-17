import type {
  DaemonFactoryActor,
  DaemonFactoryActorDefinition,
  DaemonFactoryEvent,
} from "./protocol.js";

/** Maximum actor-to-actor hops an event may have taken before it stops dispatching. */
export const MAX_FACTORY_EVENT_HOPS = 3;
/** Upper bound on factory events retained in storage. */
export const MAX_STORED_FACTORY_EVENTS = 5000;

export const FACTORY_EVENT_TOPICS = [
  "factory.job.completed",
  "factory.job.failed",
  "factory.job.dead_letter",
  "factory.job.cancelled",
  "factory.job.requeued",
  "factory.actor_turn.completed",
  "factory.actor_turn.failed",
  "factory.breaker.tripped",
  "factory.breaker.recovered",
  "factory.backpressure.active",
  "factory.backpressure.cleared",
  "factory.worktree.parked",
  "factory.worktree.merged",
  "factory.decision.created",
  "factory.decision.answered",
  "factory.decision.cancelled",
  "factory.decision.expired",
  "factory.decision.escalated",
  "factory.healer.action",
  "factory.repo.synced",
  "factory.gc.completed",
] as const;

type FactoryEventTopic = (typeof FACTORY_EVENT_TOPICS)[number];

const ACTOR_TURN_PREFIX = "factory.actor_turn.";
/** Patterns reaching actor_turn topics must name the actor namespace explicitly. */
const ACTOR_TURN_EXPLICIT_ROOT = "factory.actor";

const MAX_PAYLOAD_PROMPT_CHARS = 2000;

export interface FactoryDispatchDecision {
  dispatch: boolean;
  reason?: string;
}

/** Single-pattern match: "*", exact, or "prefix*". Mirrors factory-engine topicMatches. */
export function matchFactoryTopic(pattern: string, topic: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed === "*" || trimmed === topic) return true;
  if (trimmed.endsWith("*")) return topic.startsWith(trimmed.slice(0, -1));
  return false;
}

function isActorTurnTopic(topic: string): boolean {
  return topic.startsWith(ACTOR_TURN_PREFIX);
}

function patternMatchesTopicForActor(pattern: string, topic: string): boolean {
  if (!matchFactoryTopic(pattern, topic)) return false;
  if (!isActorTurnTopic(topic)) return true;
  // Broad wildcards ("*", "factory.*", "factory.job.*"-style lookalikes) must not
  // pull actor turn results back into actors: only explicit actor patterns count.
  return pattern.trim().startsWith(ACTOR_TURN_EXPLICIT_ROOT);
}

export function shouldDispatchFactoryEventToActor(
  event: DaemonFactoryEvent,
  actor: Pick<DaemonFactoryActor, "id" | "enabled" | "factoryCursorSeq"> & {
    definition: Pick<DaemonFactoryActorDefinition, "topics">;
  },
): FactoryDispatchDecision {
  if (!actor.enabled) return { dispatch: false, reason: "actor_disabled" };
  const topics = actor.definition.topics;
  if (!topics || topics.length === 0) return { dispatch: false, reason: "no_topics" };
  if (!topics.some((pattern) => patternMatchesTopicForActor(pattern, event.topic))) {
    const broadMatch = topics.some((pattern) => matchFactoryTopic(pattern, event.topic));
    return {
      dispatch: false,
      reason: broadMatch ? "actor_turn_requires_explicit_topic" : "topic_not_subscribed",
    };
  }
  if (event.originActorId !== undefined && event.originActorId === actor.id) {
    return { dispatch: false, reason: "self_origin" };
  }
  if ((event.hopDepth ?? 0) >= MAX_FACTORY_EVENT_HOPS) {
    return { dispatch: false, reason: "hop_limit" };
  }
  if (event.seq <= (actor.factoryCursorSeq ?? 0)) {
    return { dispatch: false, reason: "already_seen" };
  }
  return { dispatch: true };
}

export function nextHopDepth(event: Pick<DaemonFactoryEvent, "hopDepth">): number {
  return (event.hopDepth ?? 0) + 1;
}

function safePayload(payload: Record<string, unknown>): string {
  let text: string;
  try {
    text = JSON.stringify(payload, (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value,
    ) ?? "{}";
  } catch {
    text = "[unserializable payload]";
  }
  if (text.length <= MAX_PAYLOAD_PROMPT_CHARS) return text;
  return `${text.slice(0, MAX_PAYLOAD_PROMPT_CHARS)}…[truncated ${text.length - MAX_PAYLOAD_PROMPT_CHARS} chars]`;
}

/** Compact, deterministic prompt describing a factory event for an actor turn. */
export function formatFactoryEventPrompt(
  event: DaemonFactoryEvent,
  actor: Pick<DaemonFactoryActor, "id" | "name">,
): string {
  const lines = [
    `Factory event for actor ${actor.name} (${actor.id})`,
    `topic: ${event.topic}`,
    `seq: ${event.seq}`,
    `eventId: ${event.id}`,
    `source: ${event.source}`,
  ];
  if (event.jobId) lines.push(`jobId: ${event.jobId}`);
  if (event.conversationId) lines.push(`conversationId: ${event.conversationId}`);
  if (event.originActorId) lines.push(`originActorId: ${event.originActorId}`);
  lines.push(`hopDepth: ${event.hopDepth ?? 0}/${MAX_FACTORY_EVENT_HOPS}`);
  lines.push(`payload: ${safePayload(event.payload)}`);
  return lines.join("\n");
}
