import { ItemRef, type ItemKey } from "@usine/core/item";
import type { PluginName, StreamName } from "@usine/core/plugin";
import { PullRequestSize } from "@usine/core/pull-request";
import type { PullRequestReading, TriggerSource } from "@usine/plugin/source";
import { Option, type Queue, Result, Schema } from "effect";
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
   * Reads the size and the newest review of a stored pull request. `None` for another item, and
   * when its source isn't running, reports no size, throws, or answers
   * with an invalid reading.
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

const Reading = Schema.Struct({
  size: PullRequestSize,
  latestReview: Schema.Option(Schema.URL),
});

/** Throws for an answer that isn't a valid reading, which a plugin's types don't rule out. */
const parseReading = Option.map(({ size, latestReview }: PullRequestReading): PullRequestReading =>
  Reading.make({ size: PullRequestSize.make({ ...size }), latestReview }),
);

export const readPullRequestWith = (
  outcomes: Queue.Enqueue<HandlerOutcome>,
  running: (source: PluginName) => Option.Option<TriggerSource>,
): SourceDescriptions["pullRequest"] => {
  const trackReading = trackHandler(outcomes, "pullRequest");
  return (source, stream, payload) =>
    Option.flatMap(running(source), ({ pullRequest }) => {
      if (pullRequest === undefined) return Option.none();
      const answer = Result.try(() => parseReading(pullRequest(stream, payload)));
      return trackReading(source, answer).pipe(Result.getSuccess, Option.flatten);
    });
};
