import { assert, it } from "@effect/vitest";
import type { StoredBrain } from "@usine/core/agent/brain";
import { TranscriptEventView } from "@usine/api/transcript";
import { TranscriptEntry } from "@usine/engine/transcript";
import { Effect, Schema } from "effect";
import { transcriptEvent } from "../../src/operator/projection.ts";

const EntryJson = TranscriptEntry.pipe(Schema.toCodecJson, Schema.fromJsonString);
const ViewJson = Schema.toCodecJson(TranscriptEventView);

/** The row of a child session that started with `brain`, as the transcript stores it. */
const startedWith = (brain: Omit<(typeof StoredBrain)["Encoded"], "harness" | "model">) =>
  ({
    sequence: 1,
    attemptId: "attempt-1",
    direction: "outbound",
    receivedAt: "2027-01-01T08:00:00.000Z",
    envelope: {
      _tag: "OutboundEnvelope",
      version: 7,
      attemptId: "attempt-1",
      sequence: 1,
      sentAt: "2027-01-01T08:00:00.000Z",
      payload: {
        _tag: "SessionEvent",
        event: {
          _tag: "SessionStarted",
          session: {
            _tag: "ChildSession",
            id: "child-1",
            parentId: "parent-1",
            agent: "developer",
            brain: { harness: "codex", model: "gpt-6.3-astra", ...brain },
          },
        },
      },
    },
  }) as const;

// Catches an option that is lost between the session and the apps, a default that shows as set, and
// a row of an earlier version that no longer reads.
it.effect.each([
  {
    stored: { options: { effort: "persistent", fast: true, tier: "flex" } },
    labels: ["Persistent", "true", "flex"],
  },
  { stored: {}, labels: [] },
  { stored: { effort: "persistent" }, labels: ["Persistent"] },
])("shows the options of a session stored with $stored", ({ stored, labels }) =>
  Effect.gen(function* () {
    const reported = yield* Schema.decodeEffect(Schema.toCodecJson(TranscriptEntry))(
      startedWith(stored),
    );
    const written = yield* Schema.encodeEffect(EntryJson)(reported);
    const entry = yield* Schema.decodeEffect(EntryJson)(written);
    const sent = yield* Schema.encodeEffect(ViewJson)(transcriptEvent(entry));
    const { payload } = yield* Schema.decodeEffect(ViewJson)(sent);
    assert(payload._tag === "SessionEvent");
    assert.deepStrictEqual(
      payload.event.session.brain.options.map(({ valueLabel }) => valueLabel),
      labels,
    );
  }),
);
