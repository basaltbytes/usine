import { Schema } from "effect";

/**
 * The name of the GitHub check run that usine posts on a pull request loop's head for each Run,
 * such as `usine/walkthrough`: at most 100 characters, without leading or trailing spaces.
 */
export const CheckRunName = Schema.String.check(
  Schema.isPattern(/^\S(?:.*\S)?$/u, {
    message: "Expected a check run name without leading or trailing spaces",
  }),
  Schema.isMaxLength(100),
).pipe(Schema.brand("CheckRunName"));
export type CheckRunName = typeof CheckRunName.Type;

/** GitHub's numeric ID of a check run, which an update of the check run names. */
export const CheckRunId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("CheckRunId"),
);
export type CheckRunId = typeof CheckRunId.Type;

/**
 * The states of a Run's check run: `in_progress` while an Attempt runs or CI is awaited, and the
 * conclusion once the Run closes.
 */
export const CHECK_RUN_STATES = ["in_progress", "success", "failure", "cancelled"] as const;
/** The state of a Run's check run on GitHub. */
export const CheckRunState = Schema.Literals(CHECK_RUN_STATES);
export type CheckRunState = typeof CheckRunState.Type;
