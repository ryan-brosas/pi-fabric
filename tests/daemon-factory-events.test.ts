import { describe, expect, it } from "vitest";
import type { DaemonFactoryActor, DaemonFactoryEvent } from "../src/daemon/protocol.js";
import {
  FACTORY_EVENT_TOPICS,
  MAX_FACTORY_EVENT_HOPS,
  MAX_STORED_FACTORY_EVENTS,
  formatFactoryEventPrompt,
  matchFactoryTopic,
  nextHopDepth,
  shouldDispatchFactoryEventToActor,
} from "../src/daemon/factory-events.js";

function event(over: Partial<DaemonFactoryEvent> = {}): DaemonFactoryEvent {
  return {
    seq: 10,
    id: "ev-10",
    topic: "factory.job.completed",
    source: "factory",
    payload: { ok: true },
    createdAt: 1,
    ...over,
  };
}

function actor(over: Partial<DaemonFactoryActor> = {}, topics?: readonly string[]): DaemonFactoryActor {
  return {
    id: "actor-a",
    name: "Alpha",
    cwd: "/tmp",
    definition: { instructions: "x", topics: topics ?? ["factory.job.*"] },
    status: "idle",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    cursorOffset: 0,
    ...over,
  };
}

describe("constants", () => {
  it("exposes caps and topics", () => {
    expect(MAX_FACTORY_EVENT_HOPS).toBe(3);
    expect(MAX_STORED_FACTORY_EVENTS).toBe(5000);
    expect(FACTORY_EVENT_TOPICS).toHaveLength(21);
    expect(new Set(FACTORY_EVENT_TOPICS).size).toBe(21);
  });
});

describe("matchFactoryTopic", () => {
  it.each([
    ["*", "factory.job.completed", true],
    ["factory.job.completed", "factory.job.completed", true],
    ["factory.job.*", "factory.job.failed", true],
    ["factory.job.*", "factory.breaker.tripped", false],
    ["factory.job.completed", "factory.job.failed", false],
    ["  factory.job.* ", "factory.job.failed", true],
    ["", "factory.job.failed", false],
    ["   ", "factory.job.failed", false],
    ["factory.job", "factory.job.failed", false],
    ["*factory", "factory", false],
  ])("%j vs %j -> %s", (pattern, topic, expected) => {
    expect(matchFactoryTopic(pattern, topic)).toBe(expected);
  });
});

describe("shouldDispatchFactoryEventToActor", () => {
  it("dispatches a matching event", () => {
    expect(shouldDispatchFactoryEventToActor(event(), actor())).toEqual({ dispatch: true });
  });

  it.each<[string, DaemonFactoryEvent, DaemonFactoryActor, string]>([
    ["disabled", event(), actor({ enabled: false }), "actor_disabled"],
    ["undefined topics", event(), { ...actor(), definition: { instructions: "x" } }, "no_topics"],
    ["empty topics", event(), actor({}, []), "no_topics"],
    ["no pattern matches", event({ topic: "factory.breaker.tripped" }), actor(), "topic_not_subscribed"],
    ["self origin", event({ originActorId: "actor-a" }), actor(), "self_origin"],
    ["hop cap", event({ hopDepth: MAX_FACTORY_EVENT_HOPS }), actor(), "hop_limit"],
    ["hop beyond cap", event({ hopDepth: 9 }), actor(), "hop_limit"],
    ["cursor equal", event({ seq: 5 }), actor({ factoryCursorSeq: 5 }), "already_seen"],
    ["cursor ahead", event({ seq: 4 }), actor({ factoryCursorSeq: 5 }), "already_seen"],
    ["seq zero, no cursor", event({ seq: 0 }), actor(), "already_seen"],
  ])("rejects: %s", (_name, ev, act, reason) => {
    expect(shouldDispatchFactoryEventToActor(ev, act)).toEqual({ dispatch: false, reason });
  });

  it("allows other origin actors and hops below the cap", () => {
    const ev = event({ originActorId: "actor-b", hopDepth: MAX_FACTORY_EVENT_HOPS - 1 });
    expect(shouldDispatchFactoryEventToActor(ev, actor())).toEqual({ dispatch: true });
  });

  it("dispatches when seq is just above the cursor", () => {
    expect(shouldDispatchFactoryEventToActor(event({ seq: 6 }), actor({ factoryCursorSeq: 5 }))).toEqual({
      dispatch: true,
    });
  });

  describe("actor_turn exclusion", () => {
    const turn = event({ topic: "factory.actor_turn.completed", originActorId: "actor-b" });
    it.each([
      ["*"],
      ["factory.*"],
      ["factory.job.*"],
      ["factory*"],
    ])("pattern %j does not deliver actor_turn events", (pattern) => {
      const decision = shouldDispatchFactoryEventToActor(turn, actor({}, [pattern]));
      expect(decision.dispatch).toBe(false);
      expect(decision.reason).toMatch(/actor_turn_requires_explicit_topic|topic_not_subscribed/);
    });

    it("reports explicit-topic reason for star", () => {
      expect(shouldDispatchFactoryEventToActor(turn, actor({}, ["*"])).reason).toBe(
        "actor_turn_requires_explicit_topic",
      );
    });

    it.each([["factory.actor_turn.completed"], ["factory.actor_turn.*"], ["factory.actor_turn*"]])(
      "explicit pattern %j delivers",
      (pattern) => {
        expect(shouldDispatchFactoryEventToActor(turn, actor({}, [pattern]))).toEqual({ dispatch: true });
      },
    );

    it("star still delivers non-actor_turn events", () => {
      expect(shouldDispatchFactoryEventToActor(event(), actor({}, ["*"]))).toEqual({ dispatch: true });
    });

    it("explicit pattern alongside star delivers", () => {
      expect(
        shouldDispatchFactoryEventToActor(turn, actor({}, ["*", "factory.actor_turn.failed", "factory.actor_turn.c*"])),
      ).toEqual({ dispatch: true });
    });
  });
});

describe("nextHopDepth", () => {
  it("increments from zero or existing depth", () => {
    expect(nextHopDepth(event())).toBe(1);
    expect(nextHopDepth(event({ hopDepth: 0 }))).toBe(1);
    expect(nextHopDepth(event({ hopDepth: 2 }))).toBe(3);
  });
});

describe("formatFactoryEventPrompt", () => {
  const act = actor();

  it("is deterministic and includes key fields", () => {
    const ev = event({ jobId: "job-1", conversationId: "conv-1", originActorId: "actor-b", hopDepth: 2 });
    const a = formatFactoryEventPrompt(ev, act);
    expect(formatFactoryEventPrompt({ ...ev }, act)).toBe(a);
    expect(a).toContain("topic: factory.job.completed");
    expect(a).toContain("seq: 10");
    expect(a).toContain("jobId: job-1");
    expect(a).toContain("conversationId: conv-1");
    expect(a).toContain("originActorId: actor-b");
    expect(a).toContain(`hopDepth: 2/${MAX_FACTORY_EVENT_HOPS}`);
    expect(a).toContain('payload: {"ok":true}');
  });

  it("omits absent optional ids and defaults hop depth", () => {
    const a = formatFactoryEventPrompt(event(), act);
    expect(a).not.toContain("jobId:");
    expect(a).not.toContain("conversationId:");
    expect(a).not.toContain("originActorId:");
    expect(a).toContain(`hopDepth: 0/${MAX_FACTORY_EVENT_HOPS}`);
  });

  it("truncates large payloads", () => {
    const a = formatFactoryEventPrompt(event({ payload: { blob: "x".repeat(10_000) } }), act);
    expect(a.length).toBeLessThan(2600);
    expect(a).toMatch(/…\[truncated \d+ chars\]/);
  });

  it("survives unserializable payloads", () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(formatFactoryEventPrompt(event({ payload: cyc }), act)).toContain("[unserializable payload]");
    expect(formatFactoryEventPrompt(event({ payload: { n: 10n } }), act)).toContain('"n":"10"');
  });
});
