import type { Source } from "@usine/core/expression";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { GitHubItemKey, type ItemKey, ItemNumber } from "@usine/core/item";
import { GitHubLabelName, InvalidItemLabelsError } from "@usine/core/label";
import { MessageCode } from "@usine/core/message";
import { PluginName, StreamName } from "@usine/core/plugin";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { Effect, Option, Schema } from "effect";
import { readsActors } from "./identity/identity.ts";
import { IssuePayload, PullRequestPayload } from "./polling/payload.ts";

/** The stream of the issues of the registered repositories. */
export const issueStreamName = StreamName.make("github.issue");

/** The stream of the pull requests of the registered repositories. */
export const pullRequestStreamName = StreamName.make("github.pr");

/** The kind of a GitHub item, as the Board names it. */
export type GitHubItemKind = "issue" | "pr";

/** Returns the stream of a GitHub item of `kind`. */
export const kindStream = (kind: GitHubItemKind): StreamName =>
  kind === "issue" ? issueStreamName : pullRequestStreamName;

/** Whether `stream` is one of the GitHub streams. */
export const isGitHubStream = (stream: StreamName): boolean =>
  stream === issueStreamName || stream === pullRequestStreamName;

// The repository and item number are already validated before encoding.
// @effect-diagnostics-next-line schemaSync:off
const encodeGitHubItemKey = Schema.encodeSync(GitHubItemKey);

/**
 * Returns the key of item `number` of `repository`, as the Board projection and the run engine
 * store it: the canonical repository name and the number.
 */
export const gitHubItemKey = (repository: RepositoryName, number: number): ItemKey =>
  encodeGitHubItemKey([
    "github",
    RepositoryName.make(canonicalRepositoryName(repository)),
    ItemNumber.make(number),
  ]);

/** The fields of a pull request's payload that tell whether its head needs a CI fix. */
export const CiFixState = Schema.Struct({
  state: PullRequestPayload.fields.state,
  merged: PullRequestPayload.fields.merged,
  mergeable: PullRequestPayload.fields.mergeable,
  statusCheckRollup: PullRequestPayload.fields.statusCheckRollup,
});

export type CiFixState = typeof CiFixState.Type;

/**
 * Whether an open, unmerged pull request needs a CI fix: its checks failed or errored, or, without
 * checks, it conflicts with its base or GitHub can't tell whether it merges.
 */
export const needsCiFix = ({ state, merged, mergeable, statusCheckRollup }: CiFixState) =>
  state === "OPEN" &&
  !merged &&
  (statusCheckRollup === null
    ? mergeable === "CONFLICTING" || mergeable === "UNKNOWN"
    : statusCheckRollup.state === "FAILURE" || statusCheckRollup.state === "ERROR");

// Only the labels are read, so a payload stored before later fields were added still decodes.
const IssueLabels = Schema.Struct({ labels: IssuePayload.fields.labels });
const PullRequestLabels = Schema.Struct({ labels: PullRequestPayload.fields.labels });
const labelNames = Schema.decodeUnknownEffect(Schema.Array(GitHubLabelName));

/**
 * Returns the label names of an issue's or a pull request's `payload` of `stream`. Fails when the
 * payload's labels don't decode.
 */
export const payloadLabels = (
  stream: StreamName,
  payload: Schema.Json,
): Effect.Effect<ReadonlyArray<GitHubLabelName>, InvalidItemLabelsError> =>
  Schema.decodeUnknownEffect(stream === issueStreamName ? IssueLabels : PullRequestLabels)(
    payload,
  ).pipe(
    Effect.flatMap(({ labels }) => labelNames(labels.nodes.map(({ name }) => name))),
    Effect.mapError((error) => InvalidItemLabelsError.make({ message: error.message })),
  );

const LabelHistory = Schema.Struct({ labelEvents: IssuePayload.fields.labelEvents });

/** What a GitHub item adds to a loop's approval. */
export interface GitHubApprovalNotes {
  /** Forces approval with its reason. */
  readonly required: Option.Option<string>;
  /** Lines of the approval reason. */
  readonly notes: ReadonlyArray<string>;
}

/**
 * Returns what an issue's or a pull request's `payload` adds to an approval `policy` for the
 * instance's identity of `kind`. With a personal identity, a policy that reads label actors or
 * authors requires approval, because they can't tell the operator's changes from usine's. The
 * notes name who set each label.
 */
export const gitHubApprovalNotes = (
  kind: GitHubIdentityKind,
  policy: Source,
  payload: Schema.Json,
): GitHubApprovalNotes => ({
  required:
    kind === "personal" && readsActors(policy)
      ? Option.some(
          `Approval required: with a personal identity, label actors and authors can't tell your changes from usine's (${policy})`,
        )
      : Option.none(),
  notes: Option.match(Schema.decodeUnknownOption(LabelHistory)(payload), {
    onNone: () => [],
    onSome: ({ labelEvents }) =>
      Object.entries(labelEvents).map(([label, { actor }]) =>
        actor === null
          ? `Label "${label}" has an unknown actor`
          : `Label "${label}" was set by ${actor.login} (${actor.type})`,
      ),
  }),
});

/** The plugin whose source produces the GitHub streams. */
export const gitHubPluginName = PluginName.make("github");

/** The code of the `github` plugin's failure for a declared label that it couldn't create. */
export const labelNotCreatedCode = MessageCode.make("github.label_not_created");

/** The data of a `github.label_not_created` failure. */
export const LabelNotCreated = Schema.Struct({
  repository: RepositoryName,
  label: GitHubLabelName,
  errorTag: Schema.NonEmptyString,
  message: Schema.NonEmptyString,
  /** The HTTP status of GitHub's answer, or `null` without one. */
  status: Schema.NullOr(Schema.Int),
});

export type LabelNotCreated = typeof LabelNotCreated.Type;
