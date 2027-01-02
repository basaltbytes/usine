import { CheckoutOrigin } from "@usine/core/attempt/trust";
import { ItemRef, type ItemKey } from "@usine/core/item";
import type { PluginName, StreamName } from "@usine/core/plugin";
import { PullRequestSize } from "@usine/core/pull-request";
import type { PullRequestReading, TriggerSource } from "@usine/plugin/source";
import { identity, Option, type Queue, Result, Schema } from "effect";
import { type HandlerOutcome, trackHandler } from "./synchronous.ts";

export interface SourceDescriptions {
  /** Describes the stored observation when its source is loaded. */
  readonly describe: (
    source: PluginName,
    stream: StreamName,
    key: ItemKey,
    payload: Schema.Json,
  ) => Option.Option<ItemRef>;
  /**
   * Reads the size, the newest review, and the origin of a stored pull request. `None` for another
   * item, and when its source isn't running, has no handler, throws, or answers with an invalid
   * reading.
   */
  readonly pullRequest: (
    source: PluginName,
    stream: StreamName,
    payload: Schema.Json,
  ) => Option.Option<PullRequestReading>;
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

const decodeReading = Schema.decodeUnknownResult(
  Schema.Option(
    Schema.Struct({
      size: PullRequestSize,
      latestReview: Schema.Option(Schema.URL),
      origin: CheckoutOrigin,
    }),
  ),
  { onExcessProperty: "error" },
);

export const readPullRequestWith = (
  outcomes: Queue.Enqueue<HandlerOutcome>,
  running: (source: PluginName) => Option.Option<TriggerSource>,
): SourceDescriptions["pullRequest"] => {
  const trackReading = trackHandler(outcomes, "pullRequest");
  return (source, stream, payload) =>
    Option.flatMap(running(source), ({ pullRequest }) => {
      if (pullRequest === undefined) return Option.none();
      // Decoding reads the answer's properties, and a getter among them can throw.
      const answer = Result.try(() => decodeReading(pullRequest(stream, payload))).pipe(
        Result.flatMap(identity),
      );
      return trackReading(source, answer).pipe(Result.getSuccess, Option.flatten);
    });
};
