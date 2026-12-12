import { itemReferenceFor } from "../item/reference.ts";
import { BillingPools } from "@usine/core/agent/pool";
import type { TaskAttemptChangesView } from "@usine/api/task";
import { harvestedAttemptChanges, taskPullRequestState } from "./changes.ts";
import { LaneName } from "@usine/config/board";
import { boardRepositories } from "@usine/config/project";
import type { LoadedInstance } from "@usine/config/instance";
import { ItemKey } from "@usine/core/item";
import { GitHubItemNumber } from "@usine/github/item";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { type Comment } from "@usine/core/step/result";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { LoopControl } from "@usine/engine/loop-control";
import { StepOutputStore, type StoredStepOutput } from "@usine/engine/step-outputs";
import { PullRequestMerges } from "@usine/engine/pull-request-merges";
import { TaskMergeView } from "@usine/api/task";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { type RunSnapshot, RunReader } from "@usine/engine/run-reader";
import {
  Array as EffectArray,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { WorkerStatus } from "../../worker-status.ts";
import { quotaWaits } from "../machines/projection.ts";
import { readBoardItems } from "../../board/selection.ts";
import { projectedItem } from "../../board/items.ts";
import { payloadLane, projectBoard } from "../../board/projection.ts";
import { BoardItemNotFoundError, BoardProjectNotFoundError } from "../errors.ts";
import { readRunningEvents, runSummaryView, declaredWorkers } from "../projection.ts";
import {
  TaskCommentView,
  TaskItemView,
  TaskLaneView,
  TaskOutputView,
  TaskRunLaneView,
  TaskSummaryView,
  TaskView,
} from "@usine/api/task";
import type { TaskReadError } from "../errors.ts";
import { kindStream } from "@usine/github/items";
import { TriggerSources } from "../../plugins/supervisor.ts";

const isoOrNull = Option.match({ onNone: () => null, onSome: DateTime.formatIso });

/**
 * Returns the comments and reviews that a Run's Attempts posted, newest first and without
 * duplicates.
 */
const harvestedComments = (summary: RunSnapshot): ReadonlyArray<TaskCommentView> => {
  const view = (comment: Comment, endedAt: Option.Option<DateTime.Utc>) =>
    TaskCommentView.make({
      runId: summary.run.id,
      kind: comment.kind,
      url: comment.url.toString(),
      postedAt: isoOrNull(comment.at),
      attemptEndedAt: isoOrNull(endedAt),
    });
  const succeededEnd = EffectArray.findLast(summary.attempts, (attempt) =>
    Option.exists(attempt.outcome, ({ _tag }) => _tag === "Succeeded"),
  ).pipe(Option.flatMap(({ endedAt }) => endedAt));
  const delivered = Option.match(summary.step.result, {
    onNone: () => [],
    onSome: ({ facts }) =>
      facts.flatMap((fact) => (fact._tag === "Comment" ? [view(fact, succeededEnd)] : [])),
  });
  const unsuccessful = summary.attempts.flatMap((attempt) =>
    attempt.comments.map((comment) => view(comment, attempt.endedAt)),
  );
  const time = ({ postedAt, attemptEndedAt }: TaskCommentView) => postedAt ?? attemptEndedAt ?? "";
  return EffectArray.dedupeWith(
    [...delivered, ...unsuccessful].sort((a, b) => time(b).localeCompare(time(a))),
    (a, b) => a.url === b.url,
  );
};

const decodeLaneName = Schema.decodeOption(LaneName);

/**
 * Returns the Task's view of `output`, which a Run on `item` stored: its pull request is `item`
 * when that is a pull request, or else the pull request that the Attempt pushed to, and it is stale
 * when its commit differs from that pull request's last polled head.
 */
const outputView = (
  item: TaskItemView,
  output: StoredStepOutput,
  items: ReadonlyArray<TaskItemView>,
  changes: ReadonlyArray<TaskAttemptChangesView>,
) => {
  const pullRequest =
    item.kind === "pr"
      ? item.number
      : changes.find(({ attemptId }) => attemptId === output.attemptId)?.pullRequest;
  const head = items.find(({ kind, number }) => kind === "pr" && number === pullRequest)
    ?.pullRequest?.head;
  return TaskOutputView.make({
    runId: output.runId,
    attemptId: output.attemptId,
    name: output.name,
    type: output.type,
    commit: Option.getOrNull(output.commit),
    size: output.size,
    createdAt: DateTime.formatIso(output.createdAt),
    prunedAt: Option.getOrNull(Option.map(output.prunedAt, DateTime.formatIso)),
    item: item.number,
    pullRequest: pullRequest ?? null,
    stale: head !== undefined && Option.exists(output.commit, (commit) => commit !== head),
  });
};

const makeTaskReader = Effect.gen(function* () {
  const reader = yield* RunReader;
  const sources = yield* TriggerSources;
  const workerStatus = yield* WorkerStatus;
  const controls = yield* LoopControl;
  const itemReader = yield* ItemProjectionReader;
  const describeItem = yield* itemReferenceFor;
  const repositoryLabels = yield* RepositoryLabelProjectionReader;
  const budgets = yield* CycleBudgets;
  const pools = yield* BillingPools;
  const outputStore = yield* StepOutputStore;
  const mergeRecords = yield* PullRequestMerges;

  const load = Effect.fn("TaskReader.load")(function* (
    instance: LoadedInstance,
    repository: RepositoryName,
    number: GitHubItemNumber,
  ) {
    yield* Effect.annotateCurrentSpan({ repository, item: number });
    const managed = boardRepositories(instance.config).find(
      ({ name }) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
    );
    if (managed === undefined) {
      yield* Effect.logInfo("Task read refused; the repository is not a registered Project", {
        repository,
        item: number,
      });
      return yield* BoardProjectNotFoundError.make({ repository });
    }
    const [stored, labelProjection, states, asks, provisioning] = yield* Effect.all(
      [
        reader
          .list({ closedLimit: 0 })
          .pipe(Effect.flatMap((runs) => readBoardItems(itemReader, managed.name, runs))),
        repositoryLabels.get(managed.name),
        controls.states,
        budgets.asks,
        workerStatus.provisioning,
      ] as const,
      { concurrency: "unbounded" },
    );
    const summaries = yield* reader.forItems(stored.map(({ itemKey }) => itemKey));
    const runEvents = yield* readRunningEvents(reader, summaries);
    const paused = new Set(states.filter((state) => state.paused).map((state) => state.loop));
    const runWorkers = declaredWorkers(instance.config.workers);
    const waits = quotaWaits(provisioning);
    const labelNames = Option.match(labelProjection, {
      onNone: () => [],
      onSome: ({ labels }) => labels.map(({ name }) => name),
    });
    const board = yield* projectBoard(
      managed,
      labelNames,
      stored,
      summaries.map((summary) => runSummaryView(summary, paused, runWorkers, waits)),
      pools,
      asks.map(({ itemKey }) => itemKey),
      new Map(),
      new Map(),
      runEvents,
    );
    const placed = board.lanes
      .flatMap((lane) => lane.items.map((task) => ({ lane, task })))
      .find(({ task }) => task.items.some((member) => member.number === number));
    if (placed === undefined) {
      yield* Effect.logInfo("Task read found no task in the selected board items", {
        repository: managed.name,
        item: number,
        selectedItems: stored.length,
      });
      return yield* BoardItemNotFoundError.make({ repository: managed.name, item: number });
    }
    const { lane, task } = placed;
    const memberKeys = new Set(task.items.map(({ itemKey }) => itemKey));
    const projected = yield* Effect.forEach(
      stored.filter(({ itemKey }) => memberKeys.has(itemKey)),
      (item) => projectedItem(managed.name, item).pipe(Effect.result),
    );
    const details = new Map<ItemKey, TaskItemView>();
    const storedByKey = new Map(stored.map((item) => [item.itemKey, item]));
    for (const result of projected) {
      if (Result.isFailure(result)) {
        yield* Effect.logError("Task Item could not be projected; the other Items are shown", {
          repository: managed.name,
          itemKey: result.failure.itemKey,
          message: result.failure.message,
        });
        continue;
      }
      const {
        itemKey,
        kind,
        number: itemNumber,
        title,
        url,
        state,
        labels,
        conflicting,
      } = result.success;
      const storedItem = storedByKey.get(itemKey);
      const pullRequest =
        kind === "pr" && storedItem !== undefined
          ? taskPullRequestState(storedItem.payload)
          : Option.none();
      if (kind === "pr" && Option.isNone(pullRequest))
        yield* Effect.logDebug(
          "Pull request changes unavailable without a valid projected base and head",
          { repository: managed.name, itemKey },
        );
      details.set(
        itemKey,
        TaskItemView.make({
          itemKey,
          kind,
          number: itemNumber,
          title,
          url,
          state,
          labels,
          conflicting,
          pullRequest: Option.getOrNull(pullRequest),
        }),
      );
    }
    const records = yield* mergeRecords.forItems(
      Array.from(details.values()).flatMap(({ itemKey, kind }) => (kind === "pr" ? [itemKey] : [])),
    );
    const merged = new Set(records.map(({ itemKey }) => itemKey));
    const [first, ...rest] = task.items.flatMap(({ itemKey }) => {
      const detail = details.get(itemKey);
      if (detail === undefined) return [];
      // A pull request that usine merged reads as merged before polling stores the merge.
      return detail.state === "pr-open" && merged.has(itemKey)
        ? [TaskItemView.make({ ...detail, state: "pr-merged", conflicting: false })]
        : [detail];
    });
    if (first === undefined) {
      return yield* BoardItemNotFoundError.make({ repository: managed.name, item: number });
    }
    const memberRuns = summaries
      .filter(({ itemKey }) => memberKeys.has(itemKey))
      .sort(
        (a, b) =>
          DateTime.toEpochMillis(b.run.openedAt) - DateTime.toEpochMillis(a.run.openedAt) ||
          b.run.id.localeCompare(a.run.id),
      );
    const runs = memberRuns.map((summary) => runSummaryView(summary, paused, runWorkers, waits));
    const summary = TaskSummaryView.make({
      repository: managed.name,
      number: first.number,
      title: task.title,
      current: task.itemKey,
      lane: TaskLaneView.make({ id: lane.id, name: lane.name }),
      needsYou: task.needsYou,
      items: [first, ...rest],
      runs,
      runsTotal: runs.length,
      merges: records.map((record) =>
        TaskMergeView.make({
          pullRequest: record.pullRequest,
          method: record.method,
          head: record.head,
          commit: record.commit,
          mergedBy: record.mergedBy,
          mergedAt: DateTime.formatIso(record.mergedAt),
        }),
      ),
    });
    const fields = {
      repository: managed.name,
      item: number,
      origin: summary.number,
      lane: lane.name,
      items: summary.items.length,
      runs: runs.length,
    };
    return { summary, fields, managed, labelNames, details, memberRuns };
  });

  const summary = Effect.fn("TaskReader.summary")(function* (
    instance: LoadedInstance,
    repository: RepositoryName,
    number: GitHubItemNumber,
  ) {
    const loaded = yield* load(instance, repository, number);
    yield* Effect.logDebug("Read a Task", { ...loaded.fields, depth: "summary" });
    return loaded.summary;
  });

  const read = Effect.fn("TaskReader.read")(function* (
    instance: LoadedInstance,
    repository: RepositoryName,
    number: GitHubItemNumber,
  ) {
    const { summary, fields, managed, labelNames, details, memberRuns } = yield* load(
      instance,
      repository,
      number,
    );
    const inspected = yield* Effect.forEach(memberRuns, ({ run }) => reader.inspect(run.id), {
      concurrency: 4,
    });
    const comments = inspected.flatMap(harvestedComments);
    const attemptChanges = inspected.flatMap(harvestedAttemptChanges);
    const items = summary.items;
    const itemOutputs = yield* Effect.forEach(
      items,
      (item) =>
        outputStore
          .list(item.itemKey, Option.none())
          .pipe(
            Effect.map((outputs) =>
              outputs.map((output) => outputView(item, output, items, attemptChanges)),
            ),
          ),
      { concurrency: 4 },
    );
    const outputs = itemOutputs
      .flat()
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) ||
          b.runId.localeCompare(a.runId) ||
          a.name.localeCompare(b.name),
      );
    const runLanes = yield* Effect.forEach(inspected, (snapshot) =>
      Option.match(Option.flatMap(snapshot.lane, decodeLaneName), {
        onSome: (lane) => Effect.succeed({ lane: Option.some(lane), stored: true }),
        // An Event recorded before lanes were stored, or one that no lane matched.
        onNone: () =>
          payloadLane(
            sources,
            managed,
            labelNames,
            kindStream(details.get(snapshot.itemKey)?.kind ?? "issue"),
            snapshot.event.payload,
          ).pipe(Effect.map((lane) => ({ lane, stored: false }))),
      }).pipe(
        Effect.map(({ lane, stored }) => ({
          view: TaskRunLaneView.make({ runId: snapshot.run.id, lane: Option.getOrNull(lane) }),
          stored,
        })),
      ),
    );
    yield* Effect.logDebug("Read a Task", {
      ...fields,
      depth: "results",
      comments: comments.length,
      outputs: outputs.length,
      runsWithStoredLane: runLanes.filter(({ stored }) => stored).length,
      runsWithLaneFromLabels: runLanes.filter(({ view, stored }) => !stored && view.lane !== null)
        .length,
    });
    const origin = yield* reader.issueOrigin(managed.name, summary.number);
    const openedBy = Option.isNone(origin)
      ? null
      : { runId: origin.value.runId, item: yield* describeItem(itemReader, origin.value.itemKey) };
    const issues = inspected.flatMap(({ run, step }) =>
      Option.toArray(step.result).flatMap(({ facts }) =>
        facts.flatMap((issue) => (issue._tag === "Issue" ? [{ runId: run.id, issue }] : [])),
      ),
    );
    return TaskView.make({
      ...summary,
      openedBy,
      issues,
      comments,
      attemptChanges,
      runLanes: runLanes.map(({ view }) => view),
      outputs,
    });
  });

  return { summary, read } as const;
});

/**
 * Reads one task from the board projection over recent items and items with open runs.
 */
export class TaskReader extends Context.Service<
  TaskReader,
  {
    /**
     * Returns the Task that contains Item `item` of `repository`, with its Items and Run summaries.
     * Fails if the repository isn't a Project or the item isn't in the board selection.
     */
    readonly summary: (
      instance: LoadedInstance,
      repository: RepositoryName,
      item: GitHubItemNumber,
    ) => Effect.Effect<TaskSummaryView, TaskReadError>;
    /**
     * Returns the Task that contains Item `item` of `repository`, with every Run's results: its
     * comments, reviews, attempt commit ranges, and step outputs. Fails as `summary` does.
     */
    readonly read: (
      instance: LoadedInstance,
      repository: RepositoryName,
      item: GitHubItemNumber,
    ) => Effect.Effect<TaskView, TaskReadError>;
  }
>()("@usine/orchestrator/operator/task/task/TaskReader") {
  static readonly layer = Layer.effect(TaskReader, makeTaskReader);
}
