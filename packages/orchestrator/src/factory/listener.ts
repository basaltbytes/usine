import { catalog } from "@usine/api/messages";
import type { FactoryEvent, FactoryEventKind } from "@usine/core/factory-event";
import type { PluginName } from "@usine/core/plugin";
import { CursorKey, type CursorStore } from "@usine/engine/cursor";
import type { FactoryEvents } from "@usine/engine/factory-events";
import type { FactoryEventListener } from "@usine/plugin/factory-events";
import { type Context, Effect, Exit, Option, Schema } from "effect";
import { runtimeReferences } from "../plugins/host/host.ts";
import { answerWithin, reasonOf } from "../plugins/bound.ts";
import { coreFailure } from "../plugins/core-messages.ts";
import type { SourceFailures } from "../plugins/source/failures.ts";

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
export const initializeListener = Effect.fn("FactoryEvents.initializeListener")(function* (
  outbox: Pick<FactoryEvents["Service"], "latest">,
  cursors: CursorStore["Service"],
  plugin: PluginName,
) {
  const key = listenerKey(plugin);
  const stored = yield* cursors.read(key, Schema.Int);
  if (Option.isSome(stored)) return stored.value;
  const tail = yield* outbox.latest;
  yield* Effect.logInfo("Starting a factory listener", { plugin, tail });
  yield* cursors.write(key, Schema.Int, tail);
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
      yield* cursors.write(key, Schema.Int, event.sequence);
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
