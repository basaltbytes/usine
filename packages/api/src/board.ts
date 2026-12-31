import { nonBlankString } from "@usine/core/checks";
import { ProjectId, LaneItemState, LaneName, LaneSource } from "@usine/core/project";
import { ItemKey, ItemRef, PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { GitHubLabelName } from "@usine/core/label";
import { type Brand, Effect, Schema } from "effect";
import { allowed, Can } from "@usine/core/can";
import { RunStateView, RunSummaryView } from "./run/view.ts";
import { TaskUsageView } from "./run/usage.ts";

/** A lane ID or exact name supplied before the board resolves the destination. */
export const BoardLaneReference = Schema.NonEmptyString.pipe(Schema.brand("BoardLaneReference"));
export type BoardLaneReference = typeof BoardLaneReference.Type;

/** The ID of a lane on a Project's Board. */
export const BoardLaneId = BoardLaneReference.pipe(Schema.brand("BoardLaneId"));

/** The ID of a lane on a project's board. */
export type BoardLaneId = typeof BoardLaneId.Type;

/** The source of a lane: authored settings, a proposal, or default grouping. */
export const BoardLaneOrigin = Schema.Literals(["authored", "proposed", "fallback"]);

/** The source of a lane: authored settings, a proposal, or default grouping. */
export type BoardLaneOrigin = typeof BoardLaneOrigin.Type;

/** An Item of a Task, with its own title, GitHub URL, and GitHub state. */
export class BoardItemLink extends Schema.Class<
  BoardItemLink,
  Brand.Brand<"@usine/api/board/BoardItemLink">
>("@usine/orchestrator/BoardItemLink")({
  /** The stored item identity, including its stream and repository. */
  itemKey: ItemKey,
  /** Whether this item is an issue or pull request. */
  kind: Schema.Literals(["issue", "pr"]),
  /** The GitHub item number within its repository. */
  number: PullRequestNumber,
  /** The last polled GitHub title. */
  title: Schema.String,
  /** The GitHub URL for the item. */
  url: Schema.NonEmptyString,
  /** The last polled issue or pull request state used for lane placement. */
  state: LaneItemState,
  /** The last polled labels, including labels on non-current linked items. */
  labels: Schema.Array(GitHubLabelName).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** Whether this item is an open pull request with conflicts against its base. */
  conflicting: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
}) {}

/** An open or merged pull request of a Task. Closed, unmerged pull requests are excluded. */
export class BoardPullRequestView extends Schema.Class<
  BoardPullRequestView,
  Brand.Brand<"@usine/api/board/BoardPullRequestView">
>("@usine/orchestrator/BoardPullRequestView")({
  /** The pull request number within its repository. */
  number: PullRequestNumber,
  /** The GitHub pull request URL. */
  url: Schema.NonEmptyString,
  /** Whether the selected pull request is open or merged. */
  state: Schema.Literals(["pr-open", "pr-merged"]),
}) {}

/**
 * A Run that opened one of a Task's issues while it worked on an Item outside the Task. The Task
 * counts the Run among its own.
 */
export class TaskOpeningView extends Schema.Class<
  TaskOpeningView,
  Brand.Brand<"@usine/api/board/TaskOpeningView">
>("@usine/api/TaskOpeningView")({
  /** The run that opened the issue. */
  runId: RunId,
  /** The item that the run worked on, such as a Sentry issue. */
  item: ItemRef,
  /**
   * The run's part of the task's usage. Another task can count the same run: the task of `item`, or
   * of another issue that the run opened.
   */
  usage: TaskUsageView,
}) {}

/**
 * A Board card for a Task projected from linked Items and placed by its current Item. While the
 * Task's newest open Run is running and the current Item has no lane label, the card stays in the
 * lane that matched when the Run was triggered.
 *
 * @property itemKey - The current item identity used for lane placement and board moves.
 * @property kind - Whether the current item is an issue or pull request.
 * @property number - The current item number within its repository.
 * @property title - The title of the originating issue, or earliest pull request without an issue.
 * @property url - The GitHub URL for the current item.
 * @property state - The last polled state of the current item, used for lane placement.
 */
export class BoardTaskView extends Schema.Class<
  BoardTaskView,
  Brand.Brand<"@usine/api/board/BoardTaskView">
>("@usine/orchestrator/BoardTaskView")({
  ...BoardItemLink.fields,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The current item labels used for lane placement. */
  labels: Schema.Array(GitHubLabelName),
  /** The linked issues and pull requests that form the task. */
  items: Schema.Array(BoardItemLink).check(Schema.isNonEmpty()),
  /**
   * The highest-numbered open pull request, else the highest-numbered merged one, or null if
   * there is neither.
   */
  pullRequest: Schema.NullOr(BoardPullRequestView),
  /** The runs that opened the task's issues from items outside the task, in issue order. */
  openings: Schema.Array(TaskOpeningView).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** The number of saved runs across the task's items, and its `openings`. */
  runCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The number of attempts across every saved run. */
  attemptCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Additional runs needed for current actions, latest activity, and CI handoffs. */
  runContext: Schema.Array(RunSummaryView),
  /** Each loop in first-run order, with its latest state. */
  loopStates: Schema.Array(Schema.Struct({ loop: LoopName, state: RunStateView })),
  /**
   * The newest Run that needs the operator, else the open Run, else the newest Run, or null if
   * there are no Runs. A Run of `openings` is here only if the Task's Items have no Run, and
   * it never needs the operator here. A failed Run on a closed or merged Item doesn't need the
   * operator.
   */
  run: Schema.NullOr(RunSummaryView),
  /** Whether a run or cycle-budget ask on the task needs operator attention. */
  needsYou: Schema.Boolean,
  /** Whether the current Item is an open pull request whose branch conflicts with its base. */
  conflicting: Schema.Boolean,
  /**
   * The Loops whose trigger currently matches one of the Task's Items, including paused Loops, in
   * Item order and then Loop order.
   */
  loops: Schema.Array(LoopName),
  /** The summed attempt time, tokens, and cost across every saved run. */
  usage: TaskUsageView,
  /**
   * Whether this member may move the card to another lane of the project now. The lanes it can
   * move to are the board's writable lanes.
   */
  can: Schema.Struct({ move: Can }).pipe(
    Schema.withConstructorDefault(Effect.succeed({ move: allowed })),
  ),
}) {}

/** Returns the runs that a card retains, in run-opening order. Full history is on task detail. */
export const boardTaskRuns = (
  task: Pick<BoardTaskView, "run" | "runContext">,
): ReadonlyArray<RunSummaryView> =>
  [...task.runContext, ...(task.run === null ? [] : [task.run])].sort(
    (a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id),
  );

/**
 * Returns whether `run` worked on one of the task's items. It didn't if it opened one of the task's
 * issues from an item outside the task: the need for a decision on that run belongs to the task of
 * the run's own item.
 */
export const isTaskItemRun = (
  task: { readonly items: ReadonlyArray<Pick<BoardItemLink, "itemKey">> },
  run: Pick<RunSummaryView, "itemKey">,
): boolean => task.items.some(({ itemKey }) => itemKey === run.itemKey);

const BoardLaneViewFields = {
  id: BoardLaneId,
  name: LaneName,
  sources: Schema.Array(LaneSource),
  origin: BoardLaneOrigin,
  /** The lane's cards: all of them, or none when the read counts the lane instead. */
  items: Schema.Array(BoardTaskView),
  /** The number of the lane's cards, which a read of the lane's items returns page by page. */
  totalItems: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
} as const;

/**
 * An authored lane that the operator can move Items into by applying its GitHub labels.
 *
 * @property id - The lane ID used by board move requests.
 * @property name - The lane display name.
 * @property sources - The label and item-state sources used for task placement.
 * @property items - The task cards assigned to this lane.
 */
export class WritableBoardLaneView extends Schema.TaggedClass<
  WritableBoardLaneView,
  Brand.Brand<"@usine/api/board/WritableBoardLaneView">
>("@usine/orchestrator/WritableBoardLaneView")("WritableBoardLane", {
  ...BoardLaneViewFields,
  /** Always `authored`; only configured label lanes accept moves. */
  origin: Schema.Literal("authored"),
  /** Labels added to the current item when moving the task into this lane. */
  labels: Schema.Array(GitHubLabelName).check(Schema.isNonEmpty()),
}) {}

/**
 * A lane that groups Items and doesn't accept moves.
 *
 * @property id - The lane ID used by board move requests.
 * @property name - The lane display name.
 * @property sources - The label and item-state sources used for task placement.
 * @property origin - Whether the lane is authored, proposed from labels, or the default unmapped
 * grouping.
 * @property items - The task cards assigned to this lane.
 */
export class ReadOnlyBoardLaneView extends Schema.TaggedClass<
  ReadOnlyBoardLaneView,
  Brand.Brand<"@usine/api/board/ReadOnlyBoardLaneView">
>("@usine/orchestrator/ReadOnlyBoardLaneView")("ReadOnlyBoardLane", BoardLaneViewFields) {}

/** A Board lane; only `WritableBoardLaneView` accepts operator moves. */
export const BoardLaneView = Schema.Union([WritableBoardLaneView, ReadOnlyBoardLaneView]);

/** A board lane; only `WritableBoardLaneView` accepts operator moves. */
export type BoardLaneView = typeof BoardLaneView.Type;

/** An Item that couldn't be projected as a Board card. Other Items are unaffected. */
export class BoardProjectionError extends Schema.TaggedError<
  BoardProjectionError,
  Brand.Brand<"@usine/api/board/BoardProjectionError">
>("@usine/orchestrator/BoardProjectionError")("BoardProjectionError", {
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The stored item identity, including its stream and repository. */
  itemKey: ItemKey,
  /** The diagnostic text to show to the operator. */
  message: Schema.NonEmptyString,
}) {}

/** One of a project's runs whose item has no card on the board. */
export class UncardedRunView extends Schema.Class<
  UncardedRunView,
  Brand.Brand<"@usine/api/board/UncardedRunView">
>("@usine/api/UncardedRunView")({
  /** The run, which the project's `runs` contain. */
  runId: RunId,
  /** The run's item, or null when its source can't name it, such as after its plugin is removed. */
  item: Schema.NullOr(ItemRef),
  /** The issues that the run opened and that have a card, by number. */
  issues: Schema.Array(BoardItemLink),
}) {}

/** The Project's lanes and the Item failures from building their cards. */
export class BoardView extends Schema.Class<BoardView, Brand.Brand<"@usine/api/board/BoardView">>(
  "@usine/orchestrator/BoardView",
)({
  /** The configured or proposed lanes, including the unmapped lane when needed. */
  lanes: Schema.Array(BoardLaneView),
  /** Items excluded from projection because their stored data could not be decoded. */
  failures: Schema.Array(BoardProjectionError),
}) {}

export const writableLaneIds = (board: BoardView): ReadonlyArray<BoardLaneId> =>
  board.lanes.flatMap((lane) => (lane._tag === "WritableBoardLane" ? [lane.id] : []));

export const laneErrorData = (lane: BoardLaneReference, ids: ReadonlyArray<BoardLaneId>) => ({
  lane,
  writableLanes: ids.join(", "),
  writableCount: ids.length,
});

/**
 * A project's board as its page shows it: the lanes of closed and merged items are counted, and
 * every other lane has its cards.
 */
export class PagedBoardView extends Schema.Class<
  PagedBoardView,
  Brand.Brand<"@usine/api/board/PagedBoardView">
>("@usine/api/PagedBoardView")({
  /** The lanes; a counted lane has no cards and its `totalItems`. */
  lanes: Schema.Array(BoardLaneView),
  /** Items excluded from projection because their stored data could not be decoded. */
  failures: Schema.Array(BoardProjectionError),
}) {}

/** A repository label. `color` is null for catalogs stored before colors were kept. */
export class LabelView extends Schema.Class<LabelView, Brand.Brand<"@usine/api/board/LabelView">>(
  "@usine/orchestrator/LabelView",
)({
  /** The GitHub label name. */
  name: GitHubLabelName,
  /** The hexadecimal color without a leading hash, or null when unavailable. */
  color: Schema.NullOr(Schema.String),
  /** The GitHub label description, or null without one. */
  description: Schema.NullOr(Schema.String),
}) {}

/** An operator request to move one Project Item into a lane. */
export class BoardMove extends Schema.Class<BoardMove, Brand.Brand<"@usine/api/board/BoardMove">>(
  "@usine/orchestrator/BoardMove",
)({
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The GitHub item number to move within the repository. */
  item: PullRequestNumber,
  toLane: BoardLaneReference.annotate({
    description:
      "Use a writable lane ID (authored:<name>, for example authored:Ready) or its exact, unique name (Ready). IDs take precedence. Proposed lanes (proposed:<name>) and state-only lanes are read-only.",
  }),
}) {}

/** Text to publish in a project repository, with an optional writable destination. */
export const CreateIssuePayload = Schema.Struct({
  repository: RepositoryName,
  title: nonBlankString("Enter an issue title."),
  body: Schema.String,
  toLane: Schema.optionalKey(BoardMove.fields.toLane),
});

/** A project-scoped request to publish a GitHub issue. */
export class CreateIssue extends Schema.Class<
  CreateIssue,
  Brand.Brand<"@usine/api/board/CreateIssue">
>("@usine/api/CreateIssue")({
  project: ProjectId,
  ...CreateIssuePayload.fields,
}) {}

/** Identifies the new board item and links to the issue on GitHub. */
export class CreatedIssue extends Schema.Class<
  CreatedIssue,
  Brand.Brand<"@usine/api/board/CreatedIssue">
>("@usine/api/CreatedIssue")({
  repository: RepositoryName,
  number: PullRequestNumber,
  url: Schema.NonEmptyString,
}) {}
