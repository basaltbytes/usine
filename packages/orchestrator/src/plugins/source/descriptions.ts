import { ItemRef, type ItemKey } from "@usine/core/item";
import type { PluginName, StreamName } from "@usine/core/plugin";
import type { TriggerSource } from "@usine/plugin/source";
import { Option, type Queue, Result, type Schema } from "effect";
import { type HandlerOutcome, trackHandler } from "./synchronous.ts";

export interface SourceDescriptions {
  /** Describes the stored observation when its source is loaded. */
  readonly describe: (
    source: PluginName,
    stream: StreamName,
    key: ItemKey,
    payload: Schema.Json,
  ) => Option.Option<ItemRef>;
}

export const describeWith = (
  outcomes: Queue.Enqueue<HandlerOutcome>,
  running: (source: PluginName) => Option.Option<TriggerSource>,
): SourceDescriptions["describe"] => {
  const trackDescription = trackHandler(outcomes, "describe");
  return (source, stream, key, payload) =>
    Option.flatMap(running(source), (handler) => {
      const answer = Result.try(() =>
        ItemRef.make({ ...handler.describe(key, stream, payload) }),
      ).pipe(
        Result.filterOrFail(
          (ref) => ref.key === key && ref.source === source && ref.stream === stream,
          () =>
            "The description must be a valid reference to the requested item, source, and stream",
        ),
      );
      return Result.getSuccess(trackDescription(source, answer));
    });
};
