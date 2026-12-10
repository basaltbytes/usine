import { type GitHubLabelName, InvalidItemLabelsError } from "@usine/core/label";
import type { StreamName } from "@usine/core/plugin";
import { Effect, Option, type Schema } from "effect";
import { bundledLabels } from "./plugins/bundled/bundled.ts";

/**
 * Returns the labels in an item `payload` of `stream`, such as a projected Item's payload or the
 * payload of a Run's Event, read by the `labels` handler of the stream's source. Fails if the
 * payload has no labels of the shape the source reads, or the stream's items have no labels.
 */
export const payloadLabels = (
  stream: StreamName,
  payload: Schema.Json,
): Effect.Effect<ReadonlyArray<GitHubLabelName>, InvalidItemLabelsError> =>
  Option.match(bundledLabels(stream), {
    onNone: () =>
      Effect.fail(
        InvalidItemLabelsError.make({ message: `The items of ${stream} have no labels` }),
      ),
    onSome: (labels) => labels(stream, payload),
  });
