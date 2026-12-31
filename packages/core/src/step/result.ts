import { type Brand, Effect, Schema } from "effect";
import { IssueNumber } from "../issue.ts";
import { StepOutput, StepOutputRef } from "./output.ts";
import { CommitSha } from "../repository.ts";
import { AttemptId } from "../attempt/id.ts";
import { UnverifiedHandoff } from "../ci.ts";
import { OutcomeName } from "../loop.ts";

/** A commit between the workspace base and the final HEAD. */
export class Commit extends Schema.TaggedClass<
  Commit,
  Brand.Brand<"@usine/core/step/result/Commit">
>("StepResult/Commit")("Commit", {
  /** The full commit ID found between the checkout base and final HEAD. */
  sha: CommitSha,
  /** The commit subject recorded by Git. */
  summary: Schema.NonEmptyString,
}) {}

/** A pull request the agent created or updated during the Attempt. */
export class PullRequest extends Schema.TaggedClass<
  PullRequest,
  Brand.Brand<"@usine/core/step/result/PullRequest">
>("StepResult/PullRequest")("PullRequest", {
  /** The pull request number within the attempt's repository. */
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** The GitHub pull request URL, encoded as a string for storage. */
  url: Schema.URLFromString,
  /** The checkout base used to harvest this attempt, or `None` for older facts. */
  base: Schema.OptionFromOptionalKey(CommitSha).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The pushed head, or `None` for facts recorded before CI handoffs. */
  head: Schema.OptionFromOptionalKey(CommitSha).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * The newest base branch head that the pushed head merged, when the Run added only merges of the
   * base branch to the pull request that started it. `None` for any other push or pull request, and
   * when CI doesn't decide the Run.
   */
  mergedBase: Schema.OptionFromOptionalKey(CommitSha).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}

/**
 * - `issue-comment`: in an issue or pull request conversation.
 * - `review`: a submitted pull request review.
 * - `review-comment`: on a line of a pull request diff, including replies in a review thread.
 */
export const CommentKind = Schema.Literals(["issue-comment", "review", "review-comment"]);
export type CommentKind = typeof CommentKind.Type;

/**
 * A GitHub comment or review that the agent created or updated on the Run's Item. `at` is the
 * creation time of a comment or submission time of a review, or `None` for older records.
 */
export class Comment extends Schema.TaggedClass<
  Comment,
  Brand.Brand<"@usine/core/step/result/Comment">
>("StepResult/Comment")("Comment", {
  /** The GitHub URL of the comment or submitted review, encoded as a string for storage. */
  url: Schema.URLFromString,
  /** Whether this is a conversation comment, submitted review, or diff comment. */
  kind: CommentKind,
  /** The creation time of a comment or submission time of a review, or `None` for older records. */
  at: Schema.OptionFromOptionalKey(Schema.DateTimeUtcFromString),
}) {}

/** An issue opened by the agent in the run's work repository. */
export class Issue extends Schema.TaggedClass<Issue, Brand.Brand<"@usine/core/step/result/Issue">>(
  "StepResult/Issue",
)("Issue", {
  number: IssueNumber,
  url: Schema.URLFromString,
  title: Schema.NonEmptyString,
  at: Schema.DateTimeUtcFromString,
}) {}

/** Evidence of the attempt's work. */
export const StepResultFact = Schema.Union([Commit, PullRequest, Comment, Issue]);
export type StepResultFact = typeof StepResultFact.Type;

/** The agent's final message and the facts kept after workspace cleanup. */
export class StepResult extends Schema.Class<
  StepResult,
  Brand.Brand<"@usine/core/step/result/StepResult">
>("StepResult")({
  /** The producing attempt, assigned by the engine; `None` for older results. */
  attemptId: Schema.OptionFromOptionalKey(AttemptId).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The agent's final response for the completed step. */
  message: Schema.NonEmptyString,
  /** The commits and GitHub writes retained as evidence after checkout cleanup. */
  facts: Schema.Array(StepResultFact),
  /**
   * Why harvesting couldn't verify the pull request that CI waits on, or `None` if it verified
   * one, CI waits on none, or the result predates this field.
   */
  unverifiedHandoff: Schema.OptionFromOptionalKey(UnverifiedHandoff).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** Output metadata; document bodies are stored separately. */
  outputs: Schema.Array(StepOutputRef).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /**
   * The loop outcome that usine applied for this result, from the report's marker, the loop's
   * only outcome, or the operator's pick. `None` when the loop declares no outcomes.
   */
  outcome: Schema.OptionFromOptionalKey(OutcomeName).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}

/** Returns the numbers of the verified issues that the attempt of `result` reported opening. */
export const openedIssues = ({ facts }: StepResult): ReadonlyArray<IssueNumber> =>
  facts.flatMap((fact) => (fact._tag === "Issue" ? [fact.number] : []));

/** The executor completion persisted in durable storage before the engine commits it. */
export class StepCompletion extends Schema.Class<
  StepCompletion,
  Brand.Brand<"@usine/core/step/result/StepCompletion">
>("StepCompletion")({
  result: StepResult,
  outputs: Schema.Array(StepOutput),
}) {
  static fromResult(result: StepResult, outputs: ReadonlyArray<StepOutput> = []): StepCompletion {
    return StepCompletion.make({
      result: StepResult.make({ ...result, outputs: outputs.map((output) => output.ref) }),
      outputs,
    });
  }
}
