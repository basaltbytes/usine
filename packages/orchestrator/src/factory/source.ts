import { NeedView } from "@usine/api/needs";
import { ChangeBus } from "@usine/core/changes";
import { factorySource, runStream, needStream, type NeedOpened } from "@usine/core/factory-event";
import { sourceItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { CursorKey, CursorStore } from "@usine/engine/cursor";
import { FactoryEvents } from "@usine/engine/factory-events";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { LoopControl } from "@usine/engine/loop-control";
import { Context, DateTime, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { itemReferenceFor } from "../operator/item/reference.ts";
import { OverviewReader } from "../operator/overview/overview.ts";
import { TriggerIntakes, type IntakeSubscriptions } from "../plugins/intake/intake.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { FactorySettings } from "./streams.ts";

const position = Schema.Struct({ sequence: Schema.Int, backfill: Schema.String });
const make = Effect.gen(function* () {
  const intakes = yield* TriggerIntakes;
  const outbox = yield* FactoryEvents;
  const cursors = yield* CursorStore;
  const instances = yield* CurrentInstance;
  const controls = yield* LoopControl;
  const overview = yield* OverviewReader;
  const registry = yield* PluginRegistry;
  const bus = yield* ChangeBus;
  const projections = yield* ItemProjectionReader;
  const describe = yield* itemReferenceFor;
  const listening = registry.plugins.some((plugin) =>
    plugin.factoryEvents.some((kind) => kind !== "run.closed"),
  );
  const subscriptions = Effect.gen(function* () {
    const instance = yield* instances.get;
    if (
      !instance.loops.some(({ trigger }) => trigger.on === runStream || trigger.on === needStream)
    )
      return { instance, paused: new Set<never>(), loops: [] } satisfies IntakeSubscriptions;
    const paused = new Set(
      (yield* controls.states).filter((state) => state.paused).map((state) => state.loop),
    );
    return yield* intakes.reconcile(factorySource, [runStream, needStream], { instance, paused });
  });
  const observe = Effect.fn("FactorySource.observe")(function* (
    subscriptions: IntakeSubscriptions,
    stream: typeof runStream,
  ) {
    const loops = subscriptions.loops.filter((loop) => loop.stream === stream);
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
    if (Option.isSome(saved) && saved.value.backfill !== backfill) sequence = 0;
    yield* Effect.annotateCurrentSpan({ stream, sequence, loops: loops.length });
    const kind = stream === runStream ? "run.closed" : "need.opened";
    const batch = yield* outbox.after(sequence, [kind]);
    for (const { event, baseline, payload } of batch) {
      if (event._tag === "NeedClosed") continue;
      sequence = event.sequence;
      const targets = loops.filter((loop) => {
        const limit = Schema.decodeUnknownOption(FactorySettings)(loop.settings);
        return (
          Option.isSome(limit) &&
          event.depth <= limit.value.depth &&
          (loop.backfill ||
            (!baseline &&
              sequence > previous &&
              DateTime.isGreaterThan(event.recordedAt, loop.since)))
        );
      });
      if (targets.length === 0) continue;
      if (event._tag === "NeedOpened") {
        const current = yield* outbox.current(sequence, "need.opened");
        if (Option.isNone(current)) continue;
      }
      const item = Option.match(event.subject, {
        onSome: (subject) => subject.key,
        onNone: () =>
          event._tag === "RunClosed"
            ? sourceItemKey(factorySource, ["run", event.run.id])
            : sourceItemKey(factorySource, ["need", event.id]),
      });
      const intake = intakes.make(
        factorySource,
        {
          labels: Option.none(),
          approval: Option.none(),
          describe: () => event.subject,
          factoryDepth: event.depth,
        },
        subscriptions,
      );
      yield* intake.observe({
        item,
        stream,
        ordinal: sequence,
        changedAt: Option.some(event.recordedAt),
        settledAt: Option.none(),
        repository: event._tag === "RunClosed" ? Option.some(event.repository) : Option.none(),
        revision: Option.none(),
        cycleGeneration: yield* intake.generation(item),
        payload: { ...payload, sequence },
        fingerprint: [item, event._tag === "RunClosed" ? sequence : event.revision],
        loops: Option.some(targets.map((loop) => loop.name)),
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
  const encode = Effect.fn("FactorySource.encodeNeed")(function* (value: NeedView) {
    const need = yield* Schema.encodeEffect(NeedView)(value);
    const subject =
      value._tag === "CycleBudgetNeed"
        ? yield* describe(projections, value.ask.itemKey).pipe(Effect.asSome)
        : Option.none();
    return {
      id: value.id,
      revision: value.attention.revision,
      kind: value._tag,
      need,
      run: "runId" in value ? Option.some(value.runId) : Option.none(),
      subject,
    } satisfies typeof NeedOpened.Type;
  });
  const watch = Effect.fn("FactorySource.watchNeeds")(function* () {
    const { instance, loops } = yield* subscriptions;
    if (!listening && !loops.some((loop) => loop.stream === needStream))
      return yield* outbox.unwatch;
    const view = yield* overview.read(instance);
    const needs = yield* Effect.forEach([...view.needsYou, ...view.dismissedNeeds], encode);
    yield* outbox.reconcile(needs);
  });
  const recover = (error: { readonly message: string }) =>
    Effect.logError("Factory event processing failed. The next cycle retries.", {
      message: error.message,
    });
  const watchNeeds = Effect.scoped(
    Effect.gen(function* () {
      const queue = yield* Queue.sliding<void>(1);
      const { live } = yield* bus.open;
      yield* live.pipe(
        Stream.filter(({ changes }) =>
          changes.some(({ target }) => ["attention", "run", "configuration"].includes(target.kind)),
        ),
        Stream.debounce("2 seconds"),
        Stream.runForEach(() => Queue.offer(queue, undefined)),
        Effect.forkScoped,
      );
      return yield* watch().pipe(
        Effect.catch(recover),
        Effect.andThen(Effect.timeoutOption(Queue.take(queue), "60 seconds")),
        Effect.forever,
      );
    }),
  );
  const pump = (stream: typeof runStream) =>
    subscriptions.pipe(
      Effect.flatMap((subs) => observe(subs, stream)),
      Effect.catch(recover),
      Effect.andThen(Effect.sleep("1 second")),
      Effect.forever,
    );
  const sweep = outbox.sweep.pipe(
    Effect.catch(recover),
    Effect.andThen(Effect.sleep("1 day")),
    Effect.forever,
  );
  return { run: Effect.raceAllFirst([pump(runStream), pump(needStream), watchNeeds, sweep]) };
});
export class FactorySource extends Context.Service<
  FactorySource,
  { readonly run: Effect.Effect<never> }
>()("@usine/orchestrator/factory/source/FactorySource") {
  static readonly layer = Layer.effect(FactorySource, make);
}
