import { type Brand, Effect, Schema } from "effect";
import { canonicalLabelName, GitHubLabelName } from "./label.ts";

/** The Loop's identity; a Loop under a new name is a new Loop. */
export const LoopName = Schema.NonEmptyString.pipe(Schema.brand("LoopName"));

export type LoopName = typeof LoopName.Type;

/** The approval modes; with `required`, new Runs wait for an approval Event. */
export const APPROVAL_REQUIREMENTS = ["none", "required"] as const;
/** Whether a new run must wait for an operator approval before starting an attempt. */
export const ApprovalRequirement = Schema.Literals(APPROVAL_REQUIREMENTS);
export type ApprovalRequirement = typeof ApprovalRequirement.Type;

/**
 * The repository access modes. With `write`, Attempts can push and merge. With `read`, they can
 * read code and post reviews and comments but can't push; a Worker kind that can't issue such a
 * token rejects the Attempt (ADR 0011).
 */
export const LOOP_PERMISSIONS = ["write", "read"] as const;
/** The repository access granted to attempts: `read` allows comments and reviews, while `write` also allows pushes and merges (ADR 0011). */
export const LoopPermissions = Schema.Literals(LOOP_PERMISSIONS);
export type LoopPermissions = typeof LoopPermissions.Type;

/** Labels that can prove a loop completed its task; any one label satisfies the requirement. */
export const OutcomeLabels = Schema.Array(GitHubLabelName).check(Schema.isUnique());
export type OutcomeLabels = typeof OutcomeLabels.Type;

/**
 * The moments when usine applies a loop's declared label changes to the run's item: when an
 * attempt starts, and when an attempt ends with a question or a blocker.
 */
export const LOOP_LABEL_MOMENTS = ["start", "question", "blocked"] as const;
/** A moment when usine applies a loop's declared label change. */
export const LoopLabelMoment = Schema.Literals(LOOP_LABEL_MOMENTS);
export type LoopLabelMoment = typeof LoopLabelMoment.Type;

const ChangedLabels = Schema.Array(GitHubLabelName).pipe(
  Schema.check(
    Schema.makeFilter(
      (labels: ReadonlyArray<string>) =>
        new Set(labels.map(canonicalLabelName)).size === labels.length,
      { message: "Expected unique GitHub label names, ignoring case" },
    ),
  ),
  Schema.withDecodingDefaultKey(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

/**
 * The labels that usine adds to and removes from a run's item at one moment. Both lists default
 * to empty. Adding a label that the item has, or removing one that it doesn't have, changes
 * nothing.
 */
export class LoopLabelChange extends Schema.Class<
  LoopLabelChange,
  Brand.Brand<"@usine/core/loop/LoopLabelChange">
>("LoopLabelChange")({
  add: ChangedLabels,
  remove: ChangedLabels,
}) {}
