import { type Brand, Schema } from "effect";
import { closedStruct } from "./closed-struct.ts";
import { CommitSha } from "./repository.ts";

/** The state of a submitted pull request review. */
export const ReviewState = Schema.Literals([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
]);
export type ReviewState = typeof ReviewState.Type;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The size of a pull request's diff against its base, as its source reports it for one head. */
export class PullRequestSize extends Schema.Class<
  PullRequestSize,
  Brand.Brand<"@usine/core/pull-request/PullRequestSize">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "PullRequestSize",
)(
  closedStruct({
    /** The lines that the pull request adds. */
    additions: Count,
    /** The lines that the pull request removes. */
    deletions: Count,
    changedFiles: Count,
    /** The head commit that the source measured. */
    head: CommitSha,
  }),
) {}
