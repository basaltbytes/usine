import { type Brand, Schema } from "effect";

/** A check run or a commit status of a commit. */
export class CommitCheckView extends Schema.Class<
  CommitCheckView,
  Brand.Brand<"@usine/api/github/checks/CommitCheckView">
>("@usine/api/CommitCheckView")({
  name: Schema.NonEmptyString,
  /** GitHub's status, such as `queued`, `in_progress`, or `completed`. */
  status: Schema.NonEmptyString,
  /** GitHub's conclusion, such as `success` or `failure`, or null until the check completes. */
  conclusion: Schema.NullOr(Schema.NonEmptyString),
  /** An ISO 8601 timestamp, or null when GitHub gives none. */
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  /** The check's page, or null when its app gives none. */
  url: Schema.NullOr(Schema.String),
}) {}

/** The checks of a commit: failures first, then the others, check runs before statuses. */
export const CommitChecksView = Schema.Struct({ checks: Schema.Array(CommitCheckView) });
export type CommitChecksView = typeof CommitChecksView.Type;
