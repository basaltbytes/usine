import { GitHubItemNumber } from "@usine/github/item";
import { CommitSha } from "@usine/core/repository";
import type { RunSnapshot } from "@usine/engine/run-reader";
import { Option, Schema } from "effect";
import { TaskPullRequestState, TaskAttemptChangesView } from "@usine/api/task";

export const harvestedAttemptChanges = (
  snapshot: RunSnapshot,
): ReadonlyArray<TaskAttemptChangesView> =>
  snapshot.attempts.flatMap((attempt) =>
    Option.match(attempt.result, {
      onNone: () => [],
      onSome: (result) =>
        result.facts.flatMap((fact) => {
          if (fact._tag !== "PullRequest" || Option.isNone(fact.base) || Option.isNone(fact.head))
            return [];
          return [
            TaskAttemptChangesView.make({
              runId: snapshot.run.id,
              attemptId: attempt.id,
              number: attempt.number,
              loop: snapshot.run.loop,
              pullRequest: GitHubItemNumber.make(fact.number),
              base: fact.base.value,
              head: fact.head.value,
            }),
          ];
        }),
    }),
  );

const ProjectedPullRequest = Schema.Struct({
  baseRefOid: CommitSha,
  headRefOid: CommitSha,
  reviewDecision: Schema.NullOr(Schema.String),
  statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
});

const decodeProjectedPullRequest = Schema.decodeUnknownOption(ProjectedPullRequest);

export const taskPullRequestState = (payload: Schema.Json): Option.Option<TaskPullRequestState> =>
  Option.map(decodeProjectedPullRequest(payload), (payload) =>
    TaskPullRequestState.make({
      base: payload.baseRefOid,
      head: payload.headRefOid,
      checks: payload.statusCheckRollup?.state ?? null,
      review: payload.reviewDecision,
    }),
  );
