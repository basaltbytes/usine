import { ActivityCategory, ActivitySequence } from "@usine/core/activity";
import { ItemKey } from "@usine/core/item";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { Schema } from "effect";
import { HttpApiEndpoint, OpenApi } from "effect/http-api";
import { ActivityPageView } from "../activity.ts";
import { StaleOn, staleOn } from "../changes.ts";
import { CommitChecksView } from "../github/checks.ts";
import { commitChecksErrors, projectErrors } from "./errors.ts";
import { describeQuery } from "./reads.ts";

/** The most entries that a page of the activity log holds. */
const MAX_ACTIVITY_LIMIT = 100;

/** Selects and pages the entries of the activity log. */
export const ActivityLogQuery = Schema.Struct({
  before: Schema.optionalKey(ActivitySequence),
  after: Schema.optionalKey(ActivitySequence),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_ACTIVITY_LIMIT })),
  ),
  category: ActivityCategory.pipe(Schema.Array, Schema.optionalKey),
  project: Schema.optionalKey(ProjectId),
  item: Schema.optionalKey(ItemKey),
  run: Schema.optionalKey(RunId),
  failed: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(({ before, after }) => before === undefined || after === undefined, {
    message: "Pass before or after, not both",
  }),
);
export type ActivityLogQuery = typeof ActivityLogQuery.Type;

export const activityRead = HttpApiEndpoint.get("activity", "/api/activity", {
  error: projectErrors,
  query: ActivityLogQuery,
  success: ActivityPageView,
})
  .annotate(StaleOn, staleOn({ kind: "activity-entry" }))
  .annotate(
    OpenApi.Transform,
    describeQuery(
      new Map([
        [
          "before",
          "Return entries before this sequence, newest first. Cannot be combined with after.",
        ],
        [
          "after",
          "Return entries after this sequence, oldest first; 0 starts at the oldest entry. Cannot be combined with before.",
        ],
        ["limit", "The most entries to return, from 1 to 100. Defaults to 50."],
        [
          "category",
          "Return entries of this category. Repeat the parameter for more than one. Defaults to every category.",
        ],
        ["project", "Return entries of this project's repositories and loops."],
        ["item", "Return entries of the issue or pull request with this item key."],
        ["run", "Return entries of this run."],
        ["failed", "Return only failures with true, or only other entries with false."],
      ]),
    ),
  )
  .annotate(OpenApi.Summary, "Read the activity log")
  .annotate(
    OpenApi.Description,
    "Returns what the factory did, newest first: runs and their attempts, checks, label changes, issues and pull requests, and loop pauses, each with who caused it and a one-sentence `summary`. A page ends before 20 KB of JSON. Pass `next` as `before` to read older entries, until it is null. To follow the log, pass the highest sequence that you have as `after`. An entry is kept for 90 days. You see the entries of the repositories that you can read; an entry without a repository needs read access to the instance.",
  );

export const commitChecksRead = HttpApiEndpoint.get(
  "commitChecks",
  "/api/projects/:project/checks/:repository/:head",
  {
    error: commitChecksErrors,
    params: Schema.Struct({ project: ProjectId, repository: RepositoryName, head: CommitSha }),
    success: CommitChecksView,
  },
)
  .annotate(StaleOn, "never")
  .annotate(OpenApi.Summary, "Read the checks of a commit")
  .annotate(
    OpenApi.Description,
    "Reads the latest check runs and commit statuses of a commit from GitHub, failures first, without the check runs that usine posts. Requires read access to the project, and the repository must belong to it.",
  );
