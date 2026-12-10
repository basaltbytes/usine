import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { StreamName } from "@usine/core/plugin";
import { ItemProjectionSource } from "@usine/engine/item-projection";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Schema } from "effect";

/**
 * A field name, its CEL type, and `nullable` if the GitHub payload can have `null` for the field
 * or omit it.
 */
type FieldDeclaration = readonly [name: string, type: string, nullability?: "nullable"];

const objectType = (name: string, fields: ReadonlyArray<FieldDeclaration>): ObjectType =>
  ObjectType.make({
    name,
    fields: fields.map(([fieldName, fieldType, nullability]) =>
      ObjectField.make({
        name: fieldName,
        type: TypeReference.make(fieldType),
        nullable: nullability === "nullable",
      }),
    ),
  });

const actor = objectType("Actor", [["login", "string"]]);
const labelActor = objectType("LabelActor", [
  ["login", "string"],
  ["type", "string"],
]);
const labelEvent = objectType("LabelEvent", [
  ["actor", "LabelActor", "nullable"],
  ["createdAt", "string"],
]);
const label = objectType("Label", [["name", "string"]]);
const milestone = objectType("Milestone", [["title", "string"]]);
const issueType = objectType("IssueType", [["name", "string"]]);
const commit = objectType("Commit", [["oid", "string"]]);

const labels = objectType("Labels", [
  ["totalCount", "int"],
  ["nodes", "list<Label>"],
]);
const assignees = objectType("Assignees", [
  ["totalCount", "int"],
  ["nodes", "list<Actor>"],
]);
const issueComment = objectType("IssueComment", [
  ["author", "Actor", "nullable"],
  ["body", "string"],
  ["createdAt", "string"],
]);
const issueComments = objectType("IssueComments", [
  ["totalCount", "int"],
  ["nodes", "list<IssueComment>"],
]);
const pullRequestReference = objectType("PullRequestReference", [
  ["number", "int"],
  ["state", "string"],
  ["isDraft", "bool"],
  ["url", "string"],
]);
const pullRequestReferences = objectType("PullRequestReferences", [
  ["totalCount", "int"],
  ["nodes", "list<PullRequestReference>"],
]);
const issue = objectType("IssuePayload", [
  ["number", "int"],
  ["title", "string"],
  ["body", "string"],
  ["url", "string"],
  ["state", "string"],
  ["stateReason", "string", "nullable"],
  ["createdAt", "string"],
  ["updatedAt", "string"],
  ["closedAt", "string", "nullable"],
  ["author", "Actor", "nullable"],
  ["issueType", "IssueType", "nullable"],
  ["milestone", "Milestone", "nullable"],
  ["labels", "Labels"],
  ["labelEvents", "map<string,LabelEvent>"],
  ["assignees", "Assignees"],
  ["comments", "IssueComments"],
  ["closedByPullRequestsReferences", "PullRequestReferences"],
]);

const requestedReviewer = objectType("RequestedReviewer", [["login", "string", "nullable"]]);
const reviewRequest = objectType("ReviewRequest", [
  ["requestedReviewer", "RequestedReviewer", "nullable"],
]);
const reviewRequests = objectType("ReviewRequests", [
  ["totalCount", "int"],
  ["nodes", "list<ReviewRequest>"],
]);
const review = objectType("Review", [
  ["author", "Actor", "nullable"],
  ["state", "string"],
  ["body", "string"],
  ["submittedAt", "string", "nullable"],
  ["commit", "Commit", "nullable"],
]);
const reviews = objectType("Reviews", [
  ["totalCount", "int"],
  ["nodes", "list<Review>"],
]);
const reviewThreadComment = objectType("ReviewThreadComment", [
  ["author", "Actor", "nullable"],
  ["body", "string"],
]);
const reviewThreadComments = objectType("ReviewThreadComments", [
  ["totalCount", "int"],
  ["nodes", "list<ReviewThreadComment>"],
]);
const reviewThread = objectType("ReviewThread", [
  ["isResolved", "bool"],
  ["isOutdated", "bool"],
  ["path", "string"],
  ["comments", "ReviewThreadComments"],
]);
const reviewThreads = objectType("ReviewThreads", [
  ["totalCount", "int"],
  ["nodes", "list<ReviewThread>"],
]);
const pullRequestComment = objectType("PullRequestComment", [
  ["author", "Actor", "nullable"],
  ["body", "string"],
  ["createdAt", "string"],
]);
const pullRequestComments = objectType("PullRequestComments", [
  ["totalCount", "int"],
  ["nodes", "list<PullRequestComment>"],
]);
const closingIssueReference = objectType("ClosingIssueReference", [
  ["number", "int"],
  ["state", "string"],
]);
const closingIssueReferences = objectType("ClosingIssueReferences", [
  ["totalCount", "int"],
  ["nodes", "list<ClosingIssueReference>"],
]);
const statusCheckRollup = objectType("StatusCheckRollup", [["state", "string"]]);
const pullRequest = objectType("PullRequestPayload", [
  ["number", "int"],
  ["title", "string"],
  ["body", "string"],
  ["url", "string"],
  ["state", "string"],
  ["isDraft", "bool"],
  ["merged", "bool"],
  ["createdAt", "string"],
  ["updatedAt", "string"],
  ["mergedAt", "string", "nullable"],
  ["author", "Actor", "nullable"],
  ["baseRefName", "string"],
  ["baseRefOid", "string", "nullable"],
  ["headRefName", "string"],
  ["headRefOid", "string"],
  ["additions", "int"],
  ["deletions", "int"],
  ["changedFiles", "int"],
  ["reviewDecision", "string", "nullable"],
  ["mergeable", "string"],
  ["mergeStateStatus", "string"],
  ["statusCheckRollup", "StatusCheckRollup", "nullable"],
  ["labels", "Labels"],
  ["labelEvents", "map<string,LabelEvent>"],
  ["reviewRequests", "ReviewRequests"],
  ["reviews", "Reviews"],
  ["reviewThreads", "ReviewThreads"],
  ["comments", "PullRequestComments"],
  ["closingIssuesReferences", "ClosingIssueReferences"],
]);

const environment = (types: ReadonlyArray<ObjectType>, itemType: string): Environment =>
  Environment.make({
    types,
    variables: [Variable.make({ name: "item", type: TypeReference.make(itemType) })],
  });

/** The CEL environment of the issue stream, with the issue payload slice as `item`. */
export const issueEnvironment = environment(
  [
    actor,
    labelActor,
    labelEvent,
    label,
    milestone,
    issueType,
    labels,
    assignees,
    issueComment,
    issueComments,
    pullRequestReference,
    pullRequestReferences,
    issue,
  ],
  "IssuePayload",
);

/** The CEL environment of the pull request stream, with the pull request payload slice as `item`. */
export const pullRequestEnvironment = environment(
  [
    actor,
    labelActor,
    labelEvent,
    label,
    commit,
    labels,
    requestedReviewer,
    reviewRequest,
    reviewRequests,
    review,
    reviews,
    reviewThreadComment,
    reviewThreadComments,
    reviewThread,
    reviewThreads,
    pullRequestComment,
    pullRequestComments,
    closingIssueReference,
    closingIssueReferences,
    statusCheckRollup,
    pullRequest,
  ],
  "PullRequestPayload",
);

/** The GitHub streams take no setting. */
const NoSettings = Schema.Struct({});

/** The issues of the registered repositories. */
export const issueStream: StreamDescriptor<typeof NoSettings.Type> = {
  name: StreamName.make("github.issue"),
  label: "issue",
  settings: NoSettings,
  settingFields: [],
  environment: issueEnvironment,
  condition: "unless-labels",
  subject: "item",
  labels: true,
  pullRequest: false,
  backfill: true,
  loopKeys: ["labels", "ci"],
};

/** The pull requests of the registered repositories. */
export const pullRequestStream: StreamDescriptor<typeof NoSettings.Type> = {
  name: StreamName.make("github.pr"),
  label: "pull request",
  settings: NoSettings,
  settingFields: [],
  environment: pullRequestEnvironment,
  condition: "unless-labels",
  subject: "item",
  labels: true,
  pullRequest: true,
  backfill: true,
  loopKeys: ["labels", "ci", "check"],
};

/** The streams of the bundled `github` plugin. */
export const githubStreams: ReadonlyArray<StreamDescriptor> = [issueStream, pullRequestStream];

/** Returns the source of the projection of an item of `stream`: the stream's name. */
export const projectionSource = (stream: StreamName): ItemProjectionSource =>
  ItemProjectionSource.make(stream);

/** The source of an issue's projection. */
export const issueSource = projectionSource(issueStream.name);

/** The source of a pull request's projection. */
export const pullRequestSource = projectionSource(pullRequestStream.name);

/** Returns the stream of a Board item of `kind`. */
export const kindStream = (kind: "issue" | "pr"): StreamName =>
  kind === "issue" ? issueStream.name : pullRequestStream.name;
