import { definePlugin, PluginError } from "@usine/plugin";
import type { PluginFailures } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { type RefreshHint, Sources } from "@usine/plugin/source";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { CurrentInstance } from "../../../current-instance/current-instance.ts";
import { scheduleMessages } from "./messages.ts";
import { schedulePluginName, scheduleSourceStreams } from "./source.ts";
import { scheduleStreams } from "./streams.ts";
import { ScheduleTriggers } from "./triggers.ts";

/** The schedule source: a tick of each schedule loop at its cron times. */
const scheduleSource = Layer.effect(
  Sources,
  Effect.gen(function* () {
    const schedules = yield* ScheduleTriggers;
    const instances = yield* CurrentInstance;
    return {
      source: Option.some({
        streams: scheduleSourceStreams,
        run: () => schedules.run(instances),
        current: Option.none(),
        labels: Option.none(),
        approval: Option.none(),
        // A tick has no item to read again; the next cycle evaluates the schedules.
        refresh: (hint: RefreshHint) =>
          Effect.logDebug("A schedule has nothing to refresh", {
            hint: hint._tag,
            repository: hint.repository,
          }),
        delivered: Option.none(),
      }),
    };
  }),
).pipe(Layer.provide(ScheduleTriggers.layer));

/** The orchestrator's services that the schedule source reads besides its host services. */
export type ScheduleSourceServices = Exclude<Layer.Services<typeof scheduleSource>, PluginFailures>;

/**
 * The orchestrator's own services, which the schedule source keeps using until #1644 moves it to
 * its package. Only the composition root provides it.
 */
export class ScheduleSourceAccess extends Context.Service<
  ScheduleSourceAccess,
  { readonly context: Context.Context<ScheduleSourceServices> }
>()("@usine/orchestrator/plugins/bundled/schedule/plugin/ScheduleSourceAccess") {
  /** Captures the services that the schedule source reads. */
  static readonly layer = Layer.effect(
    ScheduleSourceAccess,
    Effect.map(Effect.context<ScheduleSourceServices>(), (context) => ({ context })),
  );
}

/** The bundled `schedule` plugin: the `schedule` stream and its source. */
export const schedulePlugin = definePlugin({
  name: schedulePluginName,
  settings: Schema.Struct({}),
  secrets: [],
  egress: [],
  uses: [],
  streams: scheduleStreams,
  factoryEvents: [],
  messages: scheduleMessages,
  webhook: Option.none(),
  operations: [],
  checkSettings: Option.none(),
  layer: Layer.unwrap(
    Effect.gen(function* () {
      const access = yield* Effect.serviceOption(ScheduleSourceAccess);
      if (Option.isNone(access)) {
        return yield* PluginError.make({
          message: "The schedule plugin runs only in the usine server, which lends it its services",
        });
      }
      return scheduleSource.pipe(
        Layer.provide(Layer.succeedContext(access.value.context)),
        Layer.merge(Operations.none),
      );
    }),
  ),
});
