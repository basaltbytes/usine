import { PullRequestSizes } from "@usine/engine/cycle-budget";
import { Effect, Layer, Option } from "effect";
import { TriggerSources } from "./plugins/supervisor.ts";

/** Reads the sizes that the engine records with the handler of the source that stored the item. */
export const pullRequestSizesLayer = Layer.effect(
  PullRequestSizes,
  Effect.map(TriggerSources, (sources) => ({
    read: ({ source, stream, payload }) =>
      Option.map(sources.pullRequest(source, stream, payload), ({ size }) => size),
  })),
);
