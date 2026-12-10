import { GitHubLabelName, InvalidItemLabelsError } from "@usine/core/label";
import type { StreamName } from "@usine/core/plugin";
import { IssuePayload, PullRequestPayload } from "@usine/github/polling";
import { Effect, Schema } from "effect";
import { issueStream } from "./streams.ts";

// Only the labels are read, so a payload stored before later fields were added still decodes.
const IssueLabels = Schema.Struct({ labels: IssuePayload.fields.labels });
const PullRequestLabels = Schema.Struct({ labels: PullRequestPayload.fields.labels });
const labelNames = Schema.decodeUnknownEffect(Schema.Array(GitHubLabelName));

/**
 * Returns the labels in an issue or pull request `payload` of `stream`, such as a projected Item's
 * payload or the payload of a Run's Event: the GitHub source's `labels` handler. Fails if the
 * payload has no labels of that shape.
 */
export const gitHubLabels = (
  stream: StreamName,
  payload: Schema.Json,
): Effect.Effect<ReadonlyArray<GitHubLabelName>, InvalidItemLabelsError> =>
  Schema.decodeUnknownEffect(stream === issueStream.name ? IssueLabels : PullRequestLabels)(
    payload,
  ).pipe(
    Effect.flatMap(({ labels }) => labelNames(labels.nodes.map(({ name }) => name))),
    Effect.mapError((error) => InvalidItemLabelsError.make({ message: error.message })),
  );
