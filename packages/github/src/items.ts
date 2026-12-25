import type { Source } from "@usine/core/expression";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { GitHubLabelName, InvalidItemLabelsError } from "@usine/core/label";
import { MessageCode } from "@usine/core/message";
import { PluginName, StreamName } from "@usine/core/plugin";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { type DateTime, Effect, Option, Schema } from "effect";
import { readsActors } from "./identity/identity.ts";
import { IssuePayload, PullRequestPayload } from "./polling/payload.ts";
import { PullRequestHeadFields, pullRequestState } from "./pull-request-head.ts";

/** The close time used for retention, including closed unmerged pull requests. */
export const gitHubSettledAt = (payload: Schema.JsonObject) =>
  payload.state === "OPEN"
    ? Option.none()
    : Schema.decodeUnknownOption(Schema.DateTimeUtcFromString)(
        payload.mergedAt ?? payload.closedAt ?? payload.updatedAt,
      );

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

const Time = Schema.DateTimeUtcFromString;
const eventFields = {
  createdAt: Time,
  updatedAt: Time,
  author: IssuePayload.fields.author,
  labelEvents: IssuePayload.fields.labelEvents,
};
const IssueFacts = Schema.Struct({
  ...eventFields,
  state: Schema.String,
  closedAt: Schema.NullOr(Time),
});
const PullRequestFacts = Schema.Struct({
  ...eventFields,
  state: PullRequestHeadFields.state,
  merged: PullRequestPayload.fields.merged,
  mergedAt: Schema.NullOr(Time),
  headRefOid: CommitSha,
  statusCheckRollup: PullRequestPayload.fields.statusCheckRollup,
  reviews: PullRequestPayload.fields.reviews,
});
const decodeTime = Schema.decodeUnknownEffect(Time);

/** Who last added a label that an item has, and when. */
export interface GitHubLabelSetter {
  /** `None` when GitHub no longer names the account. */
  readonly actor: Option.Option<{ readonly login: string; readonly type: string }>;
  readonly at: DateTime.Utc;
}

export interface GitHubReview {
  readonly author: Option.Option<string>;
  readonly state: string;
  readonly at: DateTime.Utc;
}

/** The parts of a GitHub item that change when something happens to it. */
export interface GitHubItemFacts {
  readonly state: "open" | "closed" | "merged";
  readonly createdAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
  /** GitHub's close or merge time, or `None` when the payload has none, as for a closed pull request. */
  readonly settledAt: Option.Option<DateTime.Utc>;
  readonly author: Option.Option<string>;
  readonly labels: ReadonlyArray<GitHubLabelName>;
  /** By label name; a label can have no record. */
  readonly labelSetters: ReadonlyMap<string, GitHubLabelSetter>;
  /** The combined state of the checks on the head, or `None` for an issue or without checks. */
  readonly checks: Option.Option<{ readonly head: CommitSha; readonly state: string }>;
  /** The submitted reviews. */
  readonly reviews: ReadonlyArray<GitHubReview>;
}

/**
 * Returns what the `payload` of an issue or a pull request of `stream` says about the item. Fails
 * when a field that it reads doesn't decode.
 */
export const gitHubItemFacts = Effect.fn("GitHubItems.facts")(function* (
  stream: StreamName,
  payload: Schema.Json,
) {
  const labels = yield* payloadLabels(stream, payload);
  const facts =
    stream === pullRequestStreamName
      ? yield* Schema.decodeUnknownEffect(PullRequestFacts)(payload)
      : yield* Schema.decodeUnknownEffect(IssueFacts)(payload);
  const settledAt = Option.fromNullOr("mergedAt" in facts ? facts.mergedAt : facts.closedAt);
  const labelSetters = new Map<string, GitHubLabelSetter>();
  for (const [name, { actor, createdAt }] of Object.entries(facts.labelEvents))
    labelSetters.set(name, { actor: Option.fromNullOr(actor), at: yield* decodeTime(createdAt) });
  const reviews: Array<GitHubReview> = [];
  for (const { author, state, submittedAt } of "reviews" in facts ? facts.reviews.nodes : [])
    // A pending review has no submission time.
    if (submittedAt !== null)
      reviews.push({
        author: Option.map(Option.fromNullOr(author), ({ login }) => login),
        state,
        at: yield* decodeTime(submittedAt),
      });
  const item: GitHubItemFacts = {
    state:
      "merged" in facts
        ? facts.merged
          ? "merged"
          : pullRequestState(facts)
        : facts.state === "OPEN"
          ? "open"
          : "closed",
    createdAt: facts.createdAt,
    updatedAt: facts.updatedAt,
    settledAt,
    author: Option.map(Option.fromNullOr(facts.author), ({ login }) => login),
    labels,
    labelSetters,
    checks:
      "headRefOid" in facts && facts.statusCheckRollup !== null
        ? Option.some({ head: facts.headRefOid, state: facts.statusCheckRollup.state })
        : Option.none(),
    reviews,
  };
  return item;
});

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
