import { BoundEffect, GITHUB_LABELS } from "@usine/core/effect";
import { PullRequestNumber, rawItemRef } from "@usine/core/item";
import { type CiHandoff, distinctEffects, missingLoopLabels } from "@usine/core/ci";
import { RunId } from "@usine/core/run";
import { CommitSha, type RepositoryName } from "@usine/core/repository";
import type { RunSnapshot } from "@usine/engine/run-reader";
import { type GitHubChecks, HeadWorkflowRunState } from "@usine/github/checks";
import { GitHubApiError } from "@usine/github/github-app";
import { gitHubPluginName, issueStreamName, pullRequestStreamName } from "@usine/github/items";
import { gitHubItemKey } from "@usine/github/item";
import { type Brand, type DateTime, Effect, Match, Option, Schema } from "effect";

const pullRequestUrl = (repository: RepositoryName, pullRequest: number) =>
  `https://github.com/${repository}/pull/${pullRequest}`;

export const checksUrl = (repository: RepositoryName, pullRequest: number) =>
  `${pullRequestUrl(repository, pullRequest)}/checks`;

/**
 * Returns the operator-facing explanation of why the label changes of the CI wait `handoff` lack
 * those of a Loop, or `None` when they include them.
 */
export const missingLabelsMessage = (
  wait: RunSnapshot,
  handoff: CiHandoff,
): Option.Option<string> => {
  const { head, pullRequest } = handoff;
  return Option.map(missingLoopLabels(handoff, wait.run.loop), ({ loop, reason }) => {
    const chain = loop === wait.run.loop ? "" : `, whose run this run's CI fix continues,`;
    const why = Match.value(reason).pipe(
      Match.when(
        "unconfigured",
        () =>
          `loop ${loop}${chain} wasn't configured when its attempt ended, so the wait has none of its labels.on_green changes`,
      ),
      Match.when(
        "unbound",
        () =>
          `usine couldn't prepare every CI effect for loop ${loop}${chain} when its attempt ended`,
      ),
      Match.when(
        "unrecorded",
        () =>
          `an earlier version of usine recorded the CI wait of loop ${loop}${chain} and read its ci.on_green only when CI passed, and ci.on_green was removed`,
      ),
      Match.exhaustive,
    );
    if (reason === "unbound")
      return `CI passed on head ${head}, but ${why}. Check the attempt's effect history, apply the missing changes by hand, then mark the failure resolved.`;
    return `CI passed on head ${head}, and usine applied the ${handoff.onGreen.length} label changes that the CI wait recorded, but ${why}. Apply loop ${loop}'s labels to pull request #${pullRequest} or its issue by hand, then mark the failure resolved. Pull request: ${pullRequestUrl(wait.repository, pullRequest)}`;
  });
};

/** Legacy waits store the item number without its repository or item reference. */
export const greenEffects = (repository: RepositoryName, handoff: CiHandoff) =>
  distinctEffects(
    handoff.onGreen.map((bound) => {
      if (bound.effect !== GITHUB_LABELS || Option.isSome(bound.target)) return bound;
      const decoded = Schema.decodeUnknownOption(Schema.JsonObject)(bound.args);
      if (Option.isNone(decoded)) return bound;
      const args = decoded.value;
      if (!Schema.is(PullRequestNumber)(args.item)) return bound;
      const stream = args.item === handoff.pullRequest ? pullRequestStreamName : issueStreamName;
      return BoundEffect.make({
        effect: bound.effect,
        args: { repository, ...args },
        target: Option.some(
          rawItemRef(gitHubItemKey(repository, args.item), gitHubPluginName, stream),
        ),
      });
    }),
  );

/**
 * CI on the recorded head of a failed CI wait hasn't passed, or its pull request closed without a
 * merge, so its completion labels stay unapplied.
 */
export class CiNotPassedError extends Schema.TaggedError<
  CiNotPassedError,
  Brand.Brand<"@usine/orchestrator/ci/ci/CiNotPassedError">
>("@usine/orchestrator/CiNotPassedError")("CiNotPassedError", {
  runId: RunId,
  head: CommitSha,
  /** An operator-facing explanation of what CI on the head still lacks. */
  message: Schema.NonEmptyString,
}) {}

export const noWorkflowRuns = HeadWorkflowRunState.make({ failed: [], running: [] });

// A refused workflow-run read, such as a private repository without Actions access, leaves the
// decision to the check rollup.
export const workflowRunsOrRollup = (
  checks: GitHubChecks["Service"],
  repository: RepositoryName,
  head: CommitSha,
  fields: { readonly runId: RunId },
  needsDeadline?: DateTime.Utc,
) =>
  checks.workflowRuns(repository, head, needsDeadline).pipe(
    Effect.catchIf(
      (error) => error._tag !== "GitHubRateLimitError",
      (error) =>
        Effect.logWarning(
          "Workflow runs on the head are unreadable; the check rollup decides alone",
          { ...fields, head, errorTag: error._tag },
        ).pipe(Effect.as(noWorkflowRuns)),
    ),
  );

export const refusal = ({ message }: { readonly message: string }) =>
  GitHubApiError.make({ operation: "update-item-labels", status: Option.none(), message });
