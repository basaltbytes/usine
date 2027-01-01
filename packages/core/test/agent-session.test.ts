import { describe, expect, it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema } from "effect";
import {
  AgentSession,
  AgentSessionEvent,
  ContextUsage,
  RateLimitWindow,
  usedUpUntil,
} from "../src/agent/session.ts";

const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(AgentSession));
const brain = { harness: "claude", model: "claude-sonnet-4-6", options: { effort: "high" } };

const window = (usedPercent: number, resetsAt?: string) =>
  RateLimitWindow.make({
    usedPercent,
    windowDurationMinutes: Option.none(),
    resetsAt: Option.map(Option.fromUndefinedOr(resetsAt), DateTime.makeUnsafe),
  });

describe("agent sessions", () => {
  it.effect("preserves the session and wait start time when replaying answer events", () =>
    Effect.gen(function* () {
      const session = { _tag: "ParentSession", id: "parent-1", agent: "developer", brain };
      const codec = Schema.toCodecJson(AgentSessionEvent);
      for (const stored of [
        { _tag: "AnswerWaiting", session, since: "2026-12-10T12:00:00.000Z" },
        { _tag: "AnswerWaitEnded", session },
      ]) {
        const event = yield* Schema.decodeEffect(codec)(stored);
        const encoded = yield* Schema.encodeEffect(codec)(event);
        expect(encoded).toEqual(stored);
      }
    }),
  );

  it("publishes a named JSON Schema definition requiring both context counts", () => {
    const { definitions } = Schema.toJsonSchemaDocument(ContextUsage);
    expect(definitions["Agent/ContextUsageEncoded"]).toMatchObject({
      required: expect.arrayContaining(["used", "window"]),
    });
  });

  it.effect("round-trips context usage and keeps older usage reports unmetered for context", () =>
    Effect.gen(function* () {
      const session = { _tag: "ParentSession", id: "parent-1", agent: "developer", brain };
      const stored = { _tag: "SessionTokensUpdated", session, totalTokens: 120 };
      const codec = Schema.toCodecJson(AgentSessionEvent);
      for (const report of [stored, { ...stored, context: { used: 800, window: 1000 } }]) {
        const event = yield* Schema.decodeEffect(codec)(report);
        const encoded = yield* Schema.encodeEffect(codec)(event);
        expect(encoded).toEqual(report);
      }
      yield* Effect.flip(
        Schema.decodeEffect(codec)({ ...stored, context: { used: 0, window: 0 } }),
      );
    }),
  );

  it.effect("preserves reasoning on replay and explains why blank blocks are invalid", () =>
    Effect.gen(function* () {
      const session = {
        _tag: "RoleSession",
        id: "turn-1",
        role: "supervisor",
        agent: "supervisor",
        brain,
      };
      const stored = {
        _tag: "ReasoningOutput",
        session,
        text: "  Checking the board.\nWhich lane?\n",
      };
      const codec = Schema.toCodecJson(AgentSessionEvent);
      const event = yield* Schema.decodeEffect(codec)(stored);
      const encoded = yield* Schema.encodeEffect(codec)(event);
      expect(encoded).toEqual(stored);
      const error = yield* Effect.flip(Schema.decodeEffect(codec)({ ...stored, text: " \n\t" }));
      expect(error.message).toContain("non-blank reasoning text");
    }),
  );

  it.effect("rejects a role name that is not kebab-case", () =>
    Effect.gen(function* () {
      for (const role of ["Decision", "decision_session", "-decision", ""]) {
        const error = yield* Effect.flip(
          decode({ _tag: "RoleSession", id: "decision-1", role, agent: "developer", brain }),
        );
        expect(error._tag).toBe("SchemaError");
      }
    }),
  );

  it.each([
    {
      name: "the latest reset among used-up windows",
      windows: [
        window(100, "2026-11-12T05:00:00Z"),
        window(120, "2026-11-15T00:00:00Z"),
        window(100, "2026-11-13T00:00:00Z"),
      ],
      expected: Option.some("2026-11-15T00:00:00.000Z"),
    },
    {
      name: "a used-up window's reset when a later window is below its allowance",
      windows: [window(100, "2026-11-12T05:00:00Z"), window(99.9, "2026-11-20T00:00:00Z")],
      expected: Option.some("2026-11-12T05:00:00.000Z"),
    },
    {
      name: "no reset when no window is used up",
      windows: [window(99, "2026-11-12T05:00:00Z")],
      expected: Option.none(),
    },
    {
      name: "no reset when a used-up window has no reset time",
      windows: [window(100, "2026-11-12T05:00:00Z"), window(100)],
      expected: Option.none(),
    },
  ])("dates used-up rate-limit windows with $name", ({ windows, expected }) => {
    expect(usedUpUntil(windows).pipe(Option.map(DateTime.formatIso))).toEqual(expected);
  });
});
