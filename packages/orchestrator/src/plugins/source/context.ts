import { labelsForRepository } from "@usine/config/project";
import type { PluginName, StreamName } from "@usine/core/plugin";
import type { LoopControl } from "@usine/engine/loop-control";
import { PluginError } from "@usine/plugin";
import type { SourceContext, TriggerIntake } from "@usine/plugin/source";
import { Effect, Option, Ref, Schema } from "effect";
import { reloadedFrom, type WatchedInstance } from "../../reloads.ts";
import type { IntakeSubscriptions, SourceHandlers, TriggerIntakes } from "../intake/intake.ts";
import type { SourceStatus } from "./status.ts";

const isPluginError = Schema.is(PluginError);

/** The core's services that a plugin's source context reads. */
export interface SourceContextServices {
  readonly intakes: TriggerIntakes["Service"];
  readonly instances: WatchedInstance;
  readonly loops: Pick<LoopControl["Service"], "states">;
  readonly status: SourceStatus["Service"];
}

/**
 * Returns what the core gives the source of `plugin`, which produces `streams`: its subscriptions,
 * read from the current instance and its unpaused loops, and its intake, which evaluates with the
 * source's `handlers` as they are when it is called.
 */
export const openSourceContext = Effect.fn("SourceContext.make")(function* (
  { intakes, instances, loops, status }: SourceContextServices,
  plugin: PluginName,
  streams: ReadonlyArray<StreamName>,
  handlers: () => SourceHandlers,
) {
  yield* Effect.annotateCurrentSpan({ plugin });
  const latest = yield* Ref.make(Option.none<IntakeSubscriptions>());
  const read = Effect.gen(function* () {
    const instance = yield* instances.get;
    const paused = new Set(
      (yield* loops.states).filter((state) => state.paused).map((state) => state.loop),
    );
    const subscriptions = yield* intakes.reconcile(plugin, streams, { instance, paused });
    yield* Ref.set(latest, Option.some(subscriptions));
    return subscriptions;
  }).pipe(
    Effect.mapError((error) =>
      isPluginError(error) ? error : PluginError.make({ message: error.message, cause: error }),
    ),
  );
  const intake = Effect.gen(function* () {
    const last = yield* Ref.get(latest);
    const subscriptions = yield* Option.match(last, {
      onNone: () => read,
      onSome: Effect.succeed,
    });
    return intakes.make(plugin, handlers(), subscriptions).contract;
  });
  const contract: TriggerIntake = {
    generation: (item) => Effect.flatMap(intake, (value) => value.generation(item)),
    observe: (observation) => Effect.flatMap(intake, (value) => value.observe(observation)),
    gone: (stream, repository, item) =>
      Effect.flatMap(intake, (value) => value.gone(stream, repository, item)),
    previous: (item) => Effect.flatMap(intake, (value) => value.previous(item)),
    unsettled: (stream, repository) =>
      Effect.flatMap(intake, (value) => value.unsettled(stream, repository)),
    resets: Effect.flatMap(intake, (value) => value.resets),
    acknowledge: (resets) => Effect.flatMap(intake, (value) => value.acknowledge(resets)),
    labelCatalog: (repository, catalog) =>
      Effect.flatMap(intake, (value) => value.labelCatalog(repository, catalog)),
    completed: (repository) =>
      Effect.flatMap(intake, (value) => value.completed(repository)).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not record the source's full read", {
            plugin,
            repository,
            message: error.message,
          }),
        ),
      ),
    signal: (repository) => status.signal(plugin, repository),
  };
  return {
    subscriptions: read.pipe(
      Effect.map(({ instance, loops: subscribed, rules }) => ({
        loops: [...subscribed, ...(rules ?? []).map(({ source }) => source)],
        repositories: instance.config.repos.map(({ name }) => ({
          repository: name,
          labels: labelsForRepository(instance.config, name),
        })),
      })),
    ),
    // The core reads a source's loops and repositories from the loaded instance, so they can
    // change only when it is loaded again.
    changed: Effect.flatMap(
      Ref.get(latest),
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ instance }) => Effect.asVoid(reloadedFrom(instances, instance)),
      }),
    ),
    intake: contract,
  } satisfies SourceContext;
});
