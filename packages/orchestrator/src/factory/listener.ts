import { catalog } from "@usine/api/messages";
import {
  FactoryEventCursor,
  type FactoryEvent,
  type FactoryEventKind,
} from "@usine/core/factory-event";
import type { PluginName } from "@usine/core/plugin";
import { CursorKey, CursorStore } from "@usine/engine/cursor";
import { FactoryEvents } from "@usine/engine/factory-events";
import { FactoryEventListener } from "@usine/plugin/factory-events";
import { Context, Effect, Exit, Option } from "effect";
import { runtimeReferences } from "../plugins/host/host.ts";
import { answerWithin, reasonOf } from "../plugins/bound.ts";
import { coreFailure } from "../plugins/core-messages.ts";
import type { PluginHandlers } from "@usine/plugin";
import { LoadedPlugins } from "../plugins/loaded/loaded.ts";
import type { AnyPlugin } from "../plugins/registry.ts";
import { SourceFailures } from "../plugins/source/failures.ts";

export const listenerKey = (plugin: PluginName) => CursorKey.make("factory-events:" + plugin);
const delays = [1000, 5000, 30000, 120000, 600000];

const deliver = Effect.fn("FactoryEvents.deliver")(function* (
  plugin: PluginName,
  listener: FactoryEventListener["Service"],
  failures: SourceFailures["Service"],
  kind: FactoryEventKind,
  event: FactoryEvent,
) {
  const { sequence } = event;
  yield* Effect.annotateCurrentSpan({ plugin, kind, sequence });
  for (let attempt = 0; ; attempt++) {
    const result = yield* Effect.exit(
      answerWithin(
        Effect.suspend(() => listener.handle(event)).pipe(
          Effect.updateContext((ambient: Context.Context<never>) => runtimeReferences(ambient)),
        ),
        "30 seconds",
      ),
    );
    if (Exit.isSuccess(result) && Option.isSome(result.value)) return;
    const delay = delays[attempt];
    const reason = Exit.isFailure(result) ? reasonOf(result.cause) : "Timed out after 30 seconds";
    if (delay === undefined) {
      const failure = yield* coreFailure(
        catalog["plugin.factory_event_skipped"],
        { plugin, kind, sequence },
        { key: "factory-event:" + sequence },
      );
      yield* failures.report(plugin, failure);
      yield* Effect.logError("Skipped factory event after six failures", {
        plugin,
        kind,
        sequence,
        reason,
      });
      return;
    }
    yield* Effect.logWarning("Retrying factory event", { plugin, kind, sequence, reason, delay });
    yield* Effect.sleep(delay);
  }
});

/** Set the starting position even when the plugin cannot start until its settings are repaired. */
const initializeListener = Effect.fn("FactoryEvents.initializeListener")(function* (
  outbox: Pick<FactoryEvents["Service"], "latest">,
  cursors: CursorStore["Service"],
  plugin: PluginName,
) {
  const key = listenerKey(plugin);
  const stored = yield* cursors.read(key, FactoryEventCursor);
  if (Option.isSome(stored)) return stored.value;
  const tail = yield* outbox.latest;
  yield* Effect.logInfo("Starting a factory listener", { plugin, tail });
  yield* cursors.write(key, FactoryEventCursor, tail);
  return tail;
});

export const listen = (
  outbox: Pick<FactoryEvents["Service"], "latest" | "after">,
  cursors: CursorStore["Service"],
  failures: SourceFailures["Service"],
  plugin: PluginName,
  kinds: ReadonlyArray<FactoryEventKind>,
  listener: FactoryEventListener["Service"],
) => {
  const key = listenerKey(plugin);
  const batch = Effect.fn("FactoryEvents.deliverBatch")(function* () {
    const sequence = yield* initializeListener(outbox, cursors, plugin);
    const events = yield* outbox.after(sequence, kinds);
    if (events.length === 0) return yield* Effect.sleep("1 second");
    for (const { kind, event, baseline } of events) {
      if (!baseline) yield* deliver(plugin, listener, failures, kind, event);
      yield* cursors.write(key, FactoryEventCursor, event.sequence);
    }
  });
  return batch().pipe(
    Effect.catch((error) =>
      Effect.logError("Could not read or acknowledge factory events", {
        plugin,
        message: error.message,
      }).pipe(Effect.andThen(Effect.sleep("5 seconds"))),
    ),
    Effect.forever,
  );
};

export const unservedListener = (plugin: AnyPlugin, handlers: Context.Context<PluginHandlers>) =>
  plugin.factoryEvents.length > 0 ===
  Option.isSome(Context.getOption(handlers, FactoryEventListener))
    ? Option.none<string>()
    : Option.some(
        "The factoryEvents declaration and FactoryEventListener must be provided together",
      );

export const factoryListeners = Effect.gen(function* () {
  const outbox = yield* FactoryEvents;
  const { loads } = yield* LoadedPlugins;
  const cursors = yield* CursorStore;
  const failures = yield* SourceFailures;
  const initialize = Effect.fn("FactoryEvents.initializeListeners")(function* (
    plugins: ReadonlyArray<AnyPlugin>,
  ) {
    const retained = new Set<string>();
    for (const plugin of plugins) {
      if (plugin.factoryEvents.length === 0) continue;
      retained.add(listenerKey(plugin.name));
      yield* initializeListener(outbox, cursors, plugin.name).pipe(
        Effect.catch((error) =>
          Effect.logError("Could not initialize the listener cursor", {
            plugin: plugin.name,
            message: error.message,
          }),
        ),
      );
    }
    for (const load of loads)
      if (load._tag !== "Loaded") retained.add(listenerKey(load.origin.name));
    yield* outbox
      .prune(retained)
      .pipe(
        Effect.catch((error) =>
          Effect.logError("Could not prune factory listener cursors", { message: error.message }),
        ),
      );
  });
  const start = Effect.fn("FactoryEvents.startListener")(function* (
    plugin: AnyPlugin,
    handlers: Context.Context<PluginHandlers>,
  ) {
    const listener = Context.getOption(handlers, FactoryEventListener);
    if (Option.isSome(listener))
      yield* listen(
        outbox,
        cursors,
        failures,
        plugin.name,
        plugin.factoryEvents,
        listener.value,
      ).pipe(Effect.forkScoped);
  });
  return { initialize, start };
});
