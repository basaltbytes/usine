import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import {
  AccessProblem,
  type AccessReport,
  accessProblemKey,
  problemRepositories,
} from "@usine/github/diagnosis";
import { type Brand, DateTime, Option, Schema } from "effect";
import { isAccessRefusal } from "../github-access/github-access.ts";
import type { LabelPreflightFinding } from "../label-reconciler.ts";
import type { RepositoryPollFailure } from "../polling/cycle.ts";
import { GitHubAccessNeed } from "./need.ts";

/** A GitHub access check: when it ended, and the problems it found. */
export class GitHubAccessView extends Schema.Class<
  GitHubAccessView,
  Brand.Brand<"@usine/orchestrator/operator/github-access/GitHubAccessView">
>("@usine/orchestrator/GitHubAccessView")({
  /** When the check ended, as an ISO 8601 timestamp; null before the first check ends. */
  checkedAt: Schema.NullOr(Schema.String),
  /** Problems that affect every repository first, then per account, then per repository. */
  problems: Schema.Array(AccessProblem),
}) {}

/** Returns the view of `report`. */
export const gitHubAccessView = (report: AccessReport): GitHubAccessView =>
  GitHubAccessView.make({
    checkedAt: DateTime.formatIso(report.checkedAt),
    problems: report.problems,
  });

/** Returns one need for each problem of `report`, in the report's order. */
export const accessNeeds = (report: Option.Option<AccessReport>): ReadonlyArray<GitHubAccessNeed> =>
  Option.match(report, {
    onNone: () => [],
    onSome: ({ problems }) =>
      problems.map((problem) =>
        GitHubAccessNeed.make({ id: `github-access:${accessProblemKey(problem)}`, problem }),
      ),
  });

/**
 * Whether `report` explains a failure with the tag `errorTag` on `repository`: GitHub refused the
 * request, and a problem names the repository or affects every repository.
 */
const explains = (
  report: Option.Option<AccessReport>,
  repository: RepositoryName,
  errorTag: string,
): boolean =>
  isAccessRefusal(errorTag) &&
  Option.exists(report, ({ problems }) =>
    problems.some((problem) => {
      const named = problemRepositories(problem);
      return (
        named.length === 0 ||
        named.some((name) => canonicalRepositoryName(name) === canonicalRepositoryName(repository))
      );
    }),
  );

/** Whether a problem of `report` explains the poll failure, which Needs attention then leaves out. */
export const explainsPollFailure = (
  report: Option.Option<AccessReport>,
  { repository, errorTag }: Pick<RepositoryPollFailure, "repository" | "errorTag">,
): boolean => explains(report, repository, errorTag);

/** Whether a problem of `report` explains the label finding, which Needs attention then leaves out. */
export const explainsFinding = (
  report: Option.Option<AccessReport>,
  { repository, errorTag }: Pick<LabelPreflightFinding, "repository" | "errorTag">,
): boolean => explains(report, repository, errorTag);
