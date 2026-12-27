import type { Source } from "@usine/core/expression";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { type GitHubLabelName, InvalidItemLabelsError } from "@usine/core/label";
import type { StreamName } from "@usine/core/plugin";
import {
  gitHubApprovalNotes,
  isGitHubStream,
  payloadLabels as gitHubPayloadLabels,
} from "@usine/github/items";
import type { ApprovalNotes } from "@usine/plugin/source";
import { Effect, Option, type Schema } from "effect";

/**
 * Returns the labels in an item `payload` of `stream`, such as a projected Item's payload or the
 * payload of a Run's Event, read with the GitHub payload schemas: the core keeps the issues and pull
 * requests it stores, and reads them whether or not the `github` plugin runs. Fails if the payload
 * has no labels of that shape, or the stream's items have no labels.
 */
export const payloadLabels = (
  stream: StreamName,
  payload: Schema.Json,
): Effect.Effect<ReadonlyArray<GitHubLabelName>, InvalidItemLabelsError> =>
  isGitHubStream(stream)
    ? gitHubPayloadLabels(stream, payload)
    : Effect.fail(
        InvalidItemLabelsError.make({ message: `The items of ${stream} have no labels` }),
      );

/**
 * Returns the notes that an item `payload` of `stream` adds to an approval `policy`, for the
 * instance's GitHub identity of `kind`: those of a GitHub item, and none for another stream. The
 * core's CI fixes read them while the `github` plugin is stopped.
 */
export const itemApprovalNotes =
  (kind: GitHubIdentityKind, stream: StreamName) =>
  (policy: Source, payload: Schema.Json): ApprovalNotes =>
    isGitHubStream(stream)
      ? gitHubApprovalNotes(kind, policy, payload)
      : { required: Option.none(), labels: [], askLabel: Option.none() };
