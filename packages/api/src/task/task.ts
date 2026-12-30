import { LaneName } from "@usine/core/project";
import { LoopName } from "@usine/core/loop";
import { GitHubLabelName } from "@usine/core/label";
import { ItemRef, ItemKey, PullRequestNumber } from "@usine/core/item";
import { AttemptId } from "@usine/core/attempt";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { StepOutputName, StepOutputType } from "@usine/core/step/output";
import { RunId } from "@usine/core/run";
import { Issue, CommentKind } from "@usine/core/step/result";
import { type Brand, Effect, Schema } from "effect";
import { BoardItemLink, BoardLaneId, TaskOpeningView } from "../board.ts";
import { RunSummaryView } from "../run/view.ts";
import { TaskMergeView } from "./merge.ts";
import { AttemptNumber } from "@usine/core/attempt";

/** The latest polled PR head, CI aggregate, and review decision. */
export class TaskPullRequestState extends Schema.Class<
  TaskPullRequestState,
  Brand.Brand<"@usine/api/task/TaskPullRequestState">
>("TaskPullRequestState")({
  base: CommitSha,
  head: CommitSha,
  checks: Schema.NullOr(Schema.String),
  review: Schema.NullOr(Schema.String),
}) {}

/**
 * An attempt's recorded commits associated with one pull request. `base` equals `head` when the
 * attempt pushed no new commits.
 */
export class TaskAttemptChangesView extends Schema.Class<
  TaskAttemptChangesView,
  Brand.Brand<"@usine/api/task/TaskAttemptChangesView">
>("TaskAttemptChangesView")({
  runId: RunId,
  attemptId: AttemptId,
  number: AttemptNumber,
  loop: LoopName,
  pullRequest: PullRequestNumber,
  base: CommitSha,
  head: CommitSha,
}) {}

/**
 * One issue or pull request of a Task, with its GitHub state as the Board card shows it.
 *
 * @property itemKey - The stored item identity, including its stream and repository.
 * @property kind - Whether this item is an issue or pull request.
 * @property number - The GitHub item number within its repository.
 * @property title - The last polled GitHub title.
 * @property url - The GitHub URL for the item.
 * @property state - The last polled issue or pull request state used for lane placement.
 */
export class TaskItemView extends Schema.Class<
  TaskItemView,
  Brand.Brand<"@usine/api/task/TaskItemView">
>("@usine/orchestrator/TaskItemView")({
  ...BoardItemLink.fields,
  /** The last polled GitHub labels for this item. */
  labels: Schema.Array(GitHubLabelName),
  /** Whether the Item is an open pull request whose branch conflicts with its base. */
  conflicting: Schema.Boolean,
  /** Latest polled PR state; null for issues and older task responses. */
  pullRequest: Schema.NullOr(TaskPullRequestState).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
}) {}

/**
 * The Task's Board lane: its current Item's lane or, while a Run runs and the Item has no lane
 * label, the lane that Run was triggered from.
 */
export class TaskLaneView extends Schema.Class<
  TaskLaneView,
  Brand.Brand<"@usine/api/task/TaskLaneView">
>("@usine/orchestrator/TaskLaneView")({
  /** The lane ID used by board move requests. */
  id: BoardLaneId,
  /** The display name of the task lane. */
  name: LaneName,
}) {}

/**
 * A comment or review an Attempt posted on its Run's Item. `postedAt` and `attemptEndedAt` are null
 * for records made before those times were stored.
 */
export class TaskCommentView extends Schema.Class<
  TaskCommentView,
  Brand.Brand<"@usine/api/task/TaskCommentView">
>("@usine/orchestrator/TaskCommentView")({
  /** The run associated with this entry. */
  runId: RunId,
  /** Whether the attributed GitHub write is a comment or review. */
  kind: CommentKind,
  /** The GitHub URL of the comment or review. */
  url: Schema.String,
  /**
   * The GitHub posting time as an ISO 8601 timestamp, or null for older records without a posting
   * time.
   */
  postedAt: Schema.NullOr(Schema.String),
  /** The attributed attempt end time, or null if no end was recorded. */
  attemptEndedAt: Schema.NullOr(Schema.String),
}) {}

/**
 * The Board lane a Run was triggered from: the lane's name as stored when the Run's Event was
 * recorded. For Events recorded before lanes were stored, the lane among the current lanes that
 * has a label the Event's Item had.
 */
export class TaskRunLaneView extends Schema.Class<
  TaskRunLaneView,
  Brand.Brand<"@usine/api/task/TaskRunLaneView">
>("@usine/orchestrator/TaskRunLaneView")({
  /** The run associated with this entry. */
  runId: RunId,
  /**
   * The lane's name as stored when the Run's Event was recorded. For Events recorded before lanes
   * were stored, the name of the lane among the current lanes that has a label the Event's Item
   * had. Null if the Event has no labels, as a schedule tick, or none of them is a lane's source.
   */
  lane: Schema.NullOr(LaneName),
}) {}

/**
 * A step output that a succeeded Attempt of a Run on one of the Task's Items stored, without its
 * content. Read the content with runOutput.
 */
export class TaskOutputView extends Schema.Class<
  TaskOutputView,
  Brand.Brand<"@usine/api/task/TaskOutputView">
>("@usine/orchestrator/TaskOutputView")({
  /** The Run whose Attempt wrote the output. */
  runId: RunId,
  /** The succeeded Attempt that wrote the output. */
  attemptId: AttemptId,
  /** The output's file-name slug, unique within its Attempt. */
  name: StepOutputName,
  /** The opaque type that the agent gave the output, such as `balade.walkthrough`. */
  type: StepOutputType,
  /** The commit the output describes, or null when the agent gave none. */
  commit: Schema.NullOr(CommitSha),
  /** The uncompressed UTF-8 byte count of the output's JSON content. */
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The time the output was first stored, as an ISO 8601 timestamp. */
  createdAt: Schema.String,
  /**
   * The time `settings.output_retention_days` deleted the output's content, as an ISO 8601
   * timestamp, or null while usine keeps it. A read of pruned content answers 410.
   */
  prunedAt: Schema.NullOr(Schema.String),
  /** The Item of the Run that wrote the output. */
  item: PullRequestNumber,
  /**
   * The pull request the output belongs to: the Run's Item when it is a pull request, or else the
   * pull request that the Attempt pushed to. Null when neither is known.
   */
  pullRequest: Schema.NullOr(PullRequestNumber),
  /**
   * Whether the output names a commit that differs from the last polled head of its pull request.
   * False when the output has no commit, or its pull request or head is unknown.
   */
  stale: Schema.Boolean,
}) {}

const taskFields = {
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /**
   * The originating issue number, or the earliest pull request number for tasks without an issue.
   */
  number: PullRequestNumber,
  /** The title of the originating item. */
  title: Schema.String,
  /**
   * The Item whose labels and state set the Task's lane (unless a running Run keeps it in its
   * trigger lane), and whose labels a Board move changes.
   */
  current: ItemKey,
  /** The board lane containing the task's current item. */
  lane: TaskLaneView,
  /**
   * Whether a Run on the Task's Items waits for approval or a failure decision, or an Item used up
   * its cycle budget.
   */
  needsYou: Schema.Boolean,
  /** Issues first, then pull requests, each by number; the first is the originating Item. */
  items: Schema.NonEmptyArray(TaskItemView),
  /**
   * The Runs that opened the Task's issues from Items outside the Task, in issue order. `runs`
   * contains them with the Runs on the Task's Items.
   */
  openings: Schema.Array(TaskOpeningView).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /** The number of saved Runs on the Task's Items and in `openings`. */
  runsTotal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The Task's pull requests that members merged through usine, oldest first. */
  merges: Schema.Array(TaskMergeView).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
};

const resultFields = {
  openedBy: Schema.NullOr(Schema.Struct({ runId: RunId, item: ItemRef })).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  issues: Schema.Array(Schema.Struct({ runId: RunId, issue: Issue })).pipe(
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /**
   * The harvested comments and reviews of every Run on the Task's Items, newest Run first, and
   * newest first within a Run.
   */
  comments: Schema.Array(TaskCommentView),
  /**
   * Recorded attempt commit ranges of every Run on the Task's Items, including attempts that pushed
   * no new commits.
   */
  attemptChanges: Schema.Array(TaskAttemptChangesView),
  /**
   * The lane each Run was triggered from, newest Run first: the lane's name as stored when the
   * Run's Event was recorded. For Events recorded before lanes were stored, the lane among the
   * current lanes that has a label the Event's Item had.
   */
  runLanes: Schema.Array(TaskRunLaneView),
  /**
   * The step outputs that the succeeded Attempts of the Task's Runs stored, newest first, without
   * their content.
   */
  outputs: Schema.Array(TaskOutputView),
};

/**
 * A Task with its newest Runs that fit 10 KB of JSON, without the results of its Runs. Tasks have
 * no stored identity; `number` is the originating Item: the earliest issue, or else the earliest
 * pull request.
 */
export class TaskSummaryView extends Schema.Class<
  TaskSummaryView,
  Brand.Brand<"@usine/api/task/TaskSummaryView">
>("@usine/api/TaskSummaryView")({
  ...taskFields,
  /**
   * The newest saved Runs on the Task's Items that fit 10 KB of JSON, without their task prompts
   * and result text.
   */
  runs: Schema.Array(RunSummaryView),
}) {}

/**
 * One Task with every Run and their results. Tasks have no stored identity; `number` is the
 * originating Item: the earliest issue, or else the earliest pull request.
 */
export class TaskView extends Schema.Class<TaskView, Brand.Brand<"@usine/api/task/TaskView">>(
  "@usine/orchestrator/TaskView",
)({
  ...taskFields,
  /** The saved Runs on the Task's Items, newest first, without their task prompts and result text. */
  runs: Schema.Array(RunSummaryView),
  ...resultFields,
}) {}

/**
 * A Task as its page first shows it: its newest 25 Runs, the identities of every Run, and the
 * results of every Run.
 */
export class TaskPageView extends Schema.Class<
  TaskPageView,
  Brand.Brand<"@usine/api/task/TaskPageView">
>("@usine/api/TaskPageView")({
  ...taskFields,
  /**
   * The newest 25 saved Runs on the Task's Items, without their task prompts and result text.
   * Read the others with the task's runs from offset `runs.length`.
   */
  runs: Schema.Array(RunSummaryView),
  /** The identities of every Run, for comments and outputs of Runs outside `runs`. */
  commentRuns: Schema.Array(
    Schema.Struct({ id: RunId, repository: RepositoryName, itemKey: ItemKey, loop: LoopName }),
  ),
  ...resultFields,
}) {}

export { Count, ItemEntryCursor, ItemEntryKind, ItemEntryView, ItemView } from "./item.ts";
export {
  PullRequestMerge,
  PullRequestMergeCheckView,
  PullRequestMergePayload,
  PullRequestMergedView,
  TaskMergeView,
} from "./merge.ts";
