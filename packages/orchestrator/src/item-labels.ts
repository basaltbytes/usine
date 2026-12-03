import { GitHubLabelName } from "@usine/core/label";
import { IssuePayload, PullRequestPayload } from "@usine/github/polling";
import { type Brand, Effect, Schema } from "effect";

// Only the labels are read, so a payload stored before later fields were added still decodes.
const IssueLabels = Schema.Struct({ labels: IssuePayload.fields.labels });
const PullRequestLabels = Schema.Struct({ labels: PullRequestPayload.fields.labels });
const labelNames = Schema.decodeUnknownEffect(Schema.Array(GitHubLabelName));

/**
 * Returns the labels in an issue or pull request `payload`, such as a projected Item's payload or
 * the payload of a Run's Event. Fails if the payload has no labels of that shape.
 */
export const payloadLabels = (kind: "issue" | "pr", payload: Schema.Json) =>
  Schema.decodeUnknownEffect(kind === "issue" ? IssueLabels : PullRequestLabels)(payload).pipe(
    Effect.flatMap(({ labels }) => labelNames(labels.nodes.map(({ name }) => name))),
  );

/**
 * An Item payload whose labels didn't decode, so a trigger's `label` and `without` lists can't be
 * checked against it.
 */
export class InvalidItemLabelsError extends Schema.TaggedError<
  InvalidItemLabelsError,
  Brand.Brand<"@usine/orchestrator/item-labels/InvalidItemLabelsError">
>("@usine/orchestrator/InvalidItemLabelsError")("InvalidItemLabelsError", {
  /** The schema failure that the payload's labels gave. */
  message: Schema.String,
}) {}
