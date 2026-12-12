import { ItemRef, type ItemKey } from "@usine/core/item";
import { PluginName, type StreamName } from "@usine/core/plugin";
import { definePlugin } from "@usine/plugin";
import { Operations } from "@usine/plugin/operation";
import { type RefreshHint, Sources } from "@usine/plugin/source";
import { Effect, Layer, Option, Schema } from "effect";
import { scheduleMessages } from "./messages.ts";
import { scheduleStreams } from "./streams.ts";
import { scheduleTicks } from "./ticks.ts";

/** The schedule source: a tick of each schedule loop at its cron times. */
const scheduleSource = Layer.effect(
  Sources,
  Effect.gen(function* () {
    const ticks = yield* scheduleTicks;
    return {
      source: Option.some({
        describe: (key: ItemKey, stream: StreamName) =>
          ItemRef.make({
            key,
            source: PluginName.make("schedule"),
            stream,
            label: "Schedule",
            url: Option.none(),
          }),
        streams: scheduleStreams.map(({ name }) => name),
        run: ticks.run,
        current: Option.none(),
        labels: Option.none(),
        // A tick has neither label actors nor an author for an approval policy to read.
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
);

/** The `schedule` plugin: the `schedule` stream and its source. */
export const schedulePlugin = definePlugin({
  name: PluginName.make("schedule"),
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
  layer: Layer.merge(scheduleSource, Operations.none),
});

export default schedulePlugin;

export { ScheduleSettings, scheduleStream, scheduleStreams } from "./streams.ts";
