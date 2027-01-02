import { type Brand, Effect, Schema, SchemaGetter } from "effect";
import { CommitSha } from "@usine/core/repository";
import { BaseRefName } from "./detection.ts";

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Timestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u, {
    message: "Expected a GitHub UTC timestamp",
  }),
);

/**
 * Decodes a nullable GraphQL connection with null as `empty`, so the payload type is non-null
 * and both shapes hash the same.
 */
const orEmpty = <A>(schema: Schema.Codec<A, A, never, never>, empty: A) =>
  Schema.NullOr(schema).pipe(
    Schema.decodeTo(schema, {
      decode: SchemaGetter.transform((value: A | null) => value ?? empty),
      encode: SchemaGetter.transform((value: A) => value),
    }),
  );

const emptyConnection = { totalCount: 0, nodes: [] } as const;

const Actor = Schema.Struct({ login: Schema.NonEmptyString });

const NullableActor = Schema.NullOr(Actor);

const Label = Schema.Struct({ name: Schema.NonEmptyString });

const Labels = Schema.Struct({ totalCount: NonNegativeInt, nodes: Schema.Array(Label) });

export const LabelEvent = Schema.Struct({
  actor: Schema.NullOr(
    Schema.Struct({ login: Schema.NonEmptyString, type: Schema.NonEmptyString }),
  ),
  createdAt: Timestamp,
});

const LabelEvents = Schema.Record(Schema.String, LabelEvent).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed({})),
);

const IssueComment = Schema.Struct({
  author: NullableActor,
  body: Schema.String,
  createdAt: Timestamp,
});

const IssueComments = Schema.Struct({
  totalCount: NonNegativeInt,
  nodes: Schema.Array(IssueComment),
});

/** The issue payload slice available to `if:` expressions and prompt interpolation. */
export const IssuePayload = Schema.Struct({
  number: PositiveInt,
  title: Schema.String,
  body: Schema.String,
  url: Schema.NonEmptyString,
  state: Schema.String,
  stateReason: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  closedAt: Schema.NullOr(Timestamp),
  author: NullableActor,
  issueType: Schema.NullOr(Schema.Struct({ name: Schema.String })),
  milestone: Schema.NullOr(Schema.Struct({ title: Schema.String })),
  labels: orEmpty(Labels, emptyConnection),
  labelEvents: LabelEvents,
  assignees: Schema.Struct({ totalCount: NonNegativeInt, nodes: Schema.Array(Actor) }),
  comments: IssueComments,
  closedByPullRequestsReferences: orEmpty(
    Schema.Struct({
      totalCount: NonNegativeInt,
      nodes: Schema.Array(
        Schema.Struct({
          number: PositiveInt,
          state: Schema.String,
          isDraft: Schema.Boolean,
          url: Schema.NonEmptyString,
        }),
      ),
    }),
    emptyConnection,
  ),
});
export type IssuePayload = typeof IssuePayload.Type;

/** Null for a deleted user or a mannequin; the null is kept in the payload. */
const RequestedReviewer = Schema.NullOr(
  Schema.Struct({ login: Schema.optionalKey(Schema.NonEmptyString) }),
);

const Review = Schema.Struct({
  author: NullableActor,
  state: Schema.String,
  body: Schema.String,
  submittedAt: Schema.NullOr(Timestamp),
  /** Absent from payloads stored before usine read it, and left out of the content hash. */
  url: Schema.optionalKey(Schema.NonEmptyString),
  commit: Schema.NullOr(Schema.Struct({ oid: Schema.NonEmptyString })),
});

const ReviewThreadComment = Schema.Struct({ author: NullableActor, body: Schema.String });

/** The pull request payload slice available to `if:` expressions and prompt interpolation. */
export const PullRequestPayload = Schema.Struct({
  number: PositiveInt,
  title: Schema.String,
  body: Schema.String,
  url: Schema.NonEmptyString,
  state: Schema.String,
  isDraft: Schema.Boolean,
  merged: Schema.Boolean,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  mergedAt: Schema.NullOr(Timestamp),
  author: NullableActor,
  baseRefName: BaseRefName,
  baseRefOid: Schema.optionalKey(CommitSha),
  headRefName: Schema.String,
  headRefOid: Schema.NonEmptyString,
  /**
   * Whether the head branch is in another repository. Absent from payloads stored before usine read
   * it, and left out of the content hash.
   */
  isCrossRepository: Schema.optionalKey(Schema.Boolean),
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  changedFiles: NonNegativeInt,
  reviewDecision: Schema.NullOr(Schema.String),
  // GitHub computes mergeability lazily, so the first fetch after the base changes can return
  // UNKNOWN. Polling fetches an open PR again after its base branch moves, and on every poll while
  // the value is UNKNOWN. Older projections decode as UNKNOWN until then.
  mergeable: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("UNKNOWN"))),
  mergeStateStatus: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("UNKNOWN"))),
  statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
  labels: orEmpty(Labels, emptyConnection),
  labelEvents: LabelEvents,
  reviewRequests: orEmpty(
    Schema.Struct({
      totalCount: NonNegativeInt,
      nodes: Schema.Array(Schema.Struct({ requestedReviewer: RequestedReviewer })),
    }),
    emptyConnection,
  ),
  reviews: orEmpty(
    Schema.Struct({ totalCount: NonNegativeInt, nodes: Schema.Array(Review) }),
    emptyConnection,
  ),
  reviewThreads: Schema.Struct({
    totalCount: NonNegativeInt,
    nodes: Schema.Array(
      Schema.Struct({
        isResolved: Schema.Boolean,
        isOutdated: Schema.Boolean,
        path: Schema.String,
        comments: Schema.Struct({
          totalCount: NonNegativeInt,
          nodes: Schema.Array(ReviewThreadComment),
        }),
      }),
    ),
  }),
  comments: IssueComments,
  closingIssuesReferences: orEmpty(
    Schema.Struct({
      totalCount: NonNegativeInt,
      nodes: Schema.Array(Schema.Struct({ number: PositiveInt, state: Schema.String })),
    }),
    emptyConnection,
  ),
});
export type PullRequestPayload = typeof PullRequestPayload.Type;

/** The hash of an item's payload content for event deduplication; timestamp-only changes keep the same hash. */
export const ContentHash = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u, { message: "Expected a SHA-256 content hash" }),
).pipe(Schema.brand("GitHubContentHash"));
export type ContentHash = typeof ContentHash.Type;

/** An issue's payload and the content hash used to decide whether it's new work. */
export class IssueSnapshot extends Schema.TaggedClass<
  IssueSnapshot,
  Brand.Brand<"@usine/github/polling/payload/IssueSnapshot">
>("@usine/github/IssueSnapshot")("IssueSnapshot", {
  /** The fetched payload slice for loop selection and prompt rendering, including its timestamps. */
  payload: IssuePayload,
  /** The SHA-256 hash of canonical payload content; timestamp-only changes keep the same hash. */
  contentHash: ContentHash,
}) {}

/** A pull request's payload and the content hash used to decide whether it's new work. */
export class PullRequestSnapshot extends Schema.TaggedClass<
  PullRequestSnapshot,
  Brand.Brand<"@usine/github/polling/payload/PullRequestSnapshot">
>("@usine/github/PullRequestSnapshot")("PullRequestSnapshot", {
  /** The fetched payload slice for loop selection and prompt rendering, including its timestamps. */
  payload: PullRequestPayload,
  /** The SHA-256 hash of canonical payload content; timestamp-only changes keep the same hash. */
  contentHash: ContentHash,
}) {}

/** The fetched item state used by selection, prompt rendering, and event deduplication. */
export const PayloadSnapshot = Schema.Union([IssueSnapshot, PullRequestSnapshot]);
export type PayloadSnapshot = typeof PayloadSnapshot.Type;
