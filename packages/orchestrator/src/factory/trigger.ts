import {
  FactoryDepth,
  FactoryEventCursor,
  FactoryEventSequence,
  factorySource,
  runStream,
  needStream,
} from "@usine/core/factory-event";
import { ItemRef, rawItemRef, sourceItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { CursorKey, CursorStore } from "@usine/engine/cursor";
import { FactoryEvents } from "@usine/engine/factory-events";
import {
  CurrentItem,
  type SourceContext,
  type TriggerSource,
  type ObservedItem,
} from "@usine/plugin/source";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import type { SourceHandlers } from "../plugins/intake/intake.ts";
import { FactorySettings } from "./streams.ts";

const position = Schema.Struct({ sequence: FactoryEventCursor, backfill: Schema.String });
const reference = Schema.decodeUnknownOption(Schema.Struct({ sequence: FactoryEventSequence }));
const subject = Schema.decodeUnknownOption(Schema.Struct({ subject: ItemRef }));
const depth = Schema.decodeUnknownEffect(Schema.Struct({ depth: FactoryDepth }));
const kindOf = (stream: typeof runStream) => (stream === runStream ? "run.closed" : "need.opened");

const make = Effect.gen(function* () {
  const outbox = yield* FactoryEvents;
  const cursors = yield* CursorStore;
  const current = Effect.fn("FactorySource.current")(
    function* ({ stream, item, payload }: ObservedItem) {
      yield* Effect.annotateCurrentSpan({ stream, item });
      const saved = reference(payload);
      if (Option.isNone(saved))
        return CurrentItem.Unknown({ reason: "Missing factory event reference" });
      const value = yield* outbox.current(saved.value.sequence, kindOf(stream));
      return Option.match(value, {
        onNone: () => CurrentItem.Gone(),
        onSome: (payload) => CurrentItem.Present({ payload }),
      });
    },
    Effect.catch((error) => Effect.succeed(CurrentItem.Unknown({ reason: error.message }))),
  );
  const observe = Effect.fn("FactorySource.observe")(function* (
    { subscriptions, intake }: SourceContext,
    stream: typeof runStream,
  ) {
    const loops = (yield* subscriptions).loops.filter((loop) => loop.stream === stream);
    if (loops.length === 0) return;
    const key = CursorKey.make("factory-stream:" + stream);
    const saved = yield* cursors.read(key, position);
    const backfill = jsonKey(
      loops
        .filter((loop) => loop.backfill)
        .map((loop) => [loop.name, DateTime.formatIso(loop.since)]),
    );
    let sequence = Option.getOrUndefined(saved)?.sequence ?? 0;
    const previous = sequence;
    if (Option.isSome(saved) && saved.value.backfill !== backfill) {
      yield* Effect.logInfo(
        "Backfill subscriptions changed. Reading factory events from the start",
        { stream, previous, backfill },
      );
      sequence = 0;
    }
    yield* Effect.annotateCurrentSpan({ stream, sequence, loops: loops.length });
    const kind = kindOf(stream);
    const batch = yield* outbox.after(sequence, [kind]);
    for (const { event, baseline, payload } of batch) {
      if (event._tag === "NeedClosed") continue;
      sequence = event.sequence;
      const targets = [];
      for (const loop of loops) {
        const settings = Schema.decodeUnknownOption(FactorySettings)(loop.settings);
        if (Option.isNone(settings)) {
          yield* Effect.logWarning("Skipped invalid factory settings", {
            stream,
            loop: loop.name,
            sequence,
          });
          continue;
        }
        const { depth } = settings.value;
        const fields = { stream, loop: loop.name, sequence, depth: event.depth, limit: depth };
        if (event.depth > depth)
          yield* Effect.logInfo("Skipped a factory event above the loop depth", fields);
        else if (loop.backfill) targets.push(loop.name);
        else if (baseline) yield* Effect.logInfo("Skipped a baseline factory event", fields);
        else if (sequence <= previous)
          yield* Effect.logInfo("Skipped a previously read factory event", fields);
        else if (!DateTime.isGreaterThan(event.recordedAt, loop.since))
          yield* Effect.logInfo("Skipped a factory event from before the subscription", {
            ...fields,
            since: loop.since,
          });
        else targets.push(loop.name);
      }
      if (targets.length === 0) continue;
      if (event._tag === "NeedOpened") {
        const current = yield* outbox.current(sequence, "need.opened");
        if (Option.isNone(current)) {
          yield* Effect.logInfo("Skipped a closed need", {
            stream,
            sequence,
            id: event.id,
            revision: event.revision,
          });
          continue;
        }
      }
      const item = Option.match(event.subject, {
        onSome: (subject) => subject.key,
        onNone: () =>
          event._tag === "RunClosed"
            ? sourceItemKey(factorySource, ["run", event.run.id])
            : sourceItemKey(factorySource, ["need", event.id]),
      });
      yield* intake.observe({
        item,
        stream,
        ordinal: sequence,
        changedAt: Option.some(event.recordedAt),
        settledAt: Option.none(),
        repository: event._tag === "RunClosed" ? Option.some(event.repository) : Option.none(),
        revision: Option.none(),
        cycleGeneration: yield* intake.generation(item),
        payload: { ...payload, sequence, depth: event.depth },
        fingerprint: [item, event._tag === "RunClosed" ? sequence : event.revision],
        loops: Option.some(targets),
        revokeScope: "all",
      });
    }
    if (
      Option.isNone(saved) ||
      saved.value.sequence !== sequence ||
      saved.value.backfill !== backfill
    )
      yield* cursors.write(key, position, { sequence, backfill });
  });

  const pump = (context: SourceContext, stream: typeof runStream) =>
    observe(context, stream).pipe(
      Effect.catch((error) =>
        Effect.logError("Factory stream read failed. The next cycle retries.", {
          stream,
          message: error.message,
        }),
      ),
      Effect.andThen(Effect.sleep("1 second")),
      Effect.forever,
    );
  const source: TriggerSource = {
    streams: [runStream, needStream],
    describe: (key, stream, payload) => {
      const ref = subject(payload);
      return Option.isNone(ref)
        ? rawItemRef(key, factorySource, stream)
        : ItemRef.make({ ...ref.value.subject, key, stream, source: factorySource });
    },
    current: Option.some(current),
    labels: Option.none(),
    approval: Option.none(),
    delivered: Option.none(),
    refresh: () => Effect.void,
    run: (context) => Effect.raceFirst(pump(context, runStream), pump(context, needStream)),
  };
  return source;
});

export const factoryHandlers: SourceHandlers = {
  labels: Option.none(),
  approval: Option.none(),
  describe: ({ payload }) => Option.map(subject(payload), ({ subject }) => subject),
  factoryDepth: ({ payload }) =>
    depth(payload).pipe(
      Effect.map(({ depth }) => depth),
      Effect.orDie,
    ),
};

export class FactoryStreams extends Context.Service<FactoryStreams, TriggerSource>()(
  "@usine/orchestrator/factory/trigger/FactoryStreams",
) {
  static readonly layer = Layer.effect(FactoryStreams, make);
}
