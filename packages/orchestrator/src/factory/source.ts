import { isOpenTag } from "@usine/core/run/state";
import { SupervisorEvents } from "../conversation/events/events.ts";
import { NeedView } from "@usine/api/needs";
import { ChangeBus } from "@usine/core/changes";
import {
  factorySource,
  needStream,
  NeedId,
  NeedKind,
  type NeedSnapshot,
} from "@usine/core/factory-event";
import { FactoryEvents } from "@usine/engine/factory-events";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { LoopControl } from "@usine/engine/loop-control";
import { Context, DateTime, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { itemReferenceFor } from "../operator/item/reference.ts";
import { OverviewReader } from "../operator/overview/overview.ts";
import { TriggerIntakes } from "../plugins/intake/intake.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { openSourceContext } from "../plugins/source/context.ts";
import { SourceStatus } from "../plugins/source/status.ts";
import { TriggerSources } from "../plugins/supervisor.ts";
import { FactoryStreams } from "./trigger.ts";

const make = Effect.gen(function* () {
  const events = yield* Effect.serviceOption(SupervisorEvents);
  const intakes = yield* TriggerIntakes;
  const outbox = yield* FactoryEvents;
  const streams = yield* FactoryStreams;
  const sources = yield* TriggerSources;
  const status = yield* SourceStatus;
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
  const context = yield* openSourceContext(
    { intakes, instances, loops: controls, status },
    factorySource,
    streams.streams,
    () => sources.handlers(factorySource),
  );
  const encode = Effect.fn("FactorySource.encodeNeed")(function* (value: NeedView) {
    const need = yield* Schema.encodeEffect(NeedView)(value);
    const subject =
      value._tag === "CycleBudgetNeed"
        ? yield* describe(projections, value.ask.itemKey).pipe(Effect.asSome)
        : Option.none();
    return {
      id: NeedId.make(value.id),
      revision: value.attention.revision,
      kind: NeedKind.make(value._tag),
      need,
      run: "runId" in value ? Option.some(value.runId) : Option.none(),
      subject,
    } satisfies typeof NeedSnapshot.Type;
  });
  const watch = Effect.fn("FactorySource.watchNeeds")(function* () {
    const { loops } = yield* context.subscriptions;
    const watching = listening || loops.some((loop) => loop.stream === needStream);
    if (!watching) {
      yield* outbox.unwatch;
      if (Option.isNone(events) || !(yield* events.value.journal.awaitingSnapshot)) return;
    }
    const instance = yield* instances.get;
    const started = yield* DateTime.now;
    const view = yield* overview.read(instance);
    if (watching) {
      const needs = yield* Effect.forEach([...view.needsYou, ...view.dismissedNeeds], encode);
      yield* outbox.reconcile(needs);
    }
    if (Option.isSome(events)) {
      const openRuns = view.projects.flatMap(({ runs }) =>
        runs.filter(({ state }) => isOpenTag(state._tag)).map(({ id }) => id),
      );
      yield* events.value.journal.observedNeeds(started, openRuns);
    }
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
  const sweep = outbox.sweep.pipe(
    Effect.catch(recover),
    Effect.andThen(Effect.sleep("1 day")),
    Effect.forever,
  );
  const run = streams.run(context).pipe(Effect.catch(recover), Effect.forever);
  return { run: Effect.raceAllFirst([run, watchNeeds, sweep]) };
});
export class FactorySource extends Context.Service<
  FactorySource,
  { readonly run: Effect.Effect<never> }
>()("@usine/orchestrator/factory/source/FactorySource") {
  static readonly layer = Layer.effect(FactorySource, make);
}
