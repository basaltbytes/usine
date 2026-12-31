import { isGitHubStream } from "@usine/github/items";
import type { ItemRunHistory } from "@usine/engine/run-reader";
import type { PoolDescriptor } from "@usine/core/agent/pool";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import {
  isSettledItemState,
  LabelLaneSource,
  Lane,
  type LaneItemState,
  LaneName,
  type LaneSource,
} from "@usine/config/board";
import type { ManagedRepo } from "@usine/config/factory";
import type { Event } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import type { ItemProjection } from "@usine/engine/item-projection";
import { ItemLabelMutation } from "@usine/github/item-writer";
import { Effect, Option, Result } from "effect";
import {
  BoardTaskView,
  BoardLaneId,
  BoardProjectionError,
  BoardView,
  ReadOnlyBoardLaneView,
  WritableBoardLaneView,
} from "@usine/api/board";
import { type RunSummaryView } from "@usine/api/run";
import type { RunUsageView } from "@usine/api/run";
import { payloadLabels } from "../item-labels.ts";
import { projectedItem, type ProjectedItem } from "./items.ts";
import type { IssueOpenings } from "./openings.ts";
import { taskCards } from "./tasks.ts";
import type { StreamName } from "@usine/core/plugin";
import { kindStream } from "@usine/github/items";
import type { TriggerSources } from "../plugins/supervisor.ts";

interface LaneDefinition {
  readonly lane: Lane;
  readonly origin: "authored" | "proposed";
}

const labelSources = (sources: ReadonlyArray<LaneSource>): ReadonlyArray<GitHubLabelName> =>
  sources.flatMap((source) => ("label" in source ? [source.label] : []));

const stateSources = (sources: ReadonlyArray<LaneSource>): ReadonlyArray<LaneItemState> =>
  sources.flatMap((source) => ("state" in source ? [source.state] : []));

const proposedLanes = (repositoryLabels: ReadonlyArray<string>): ReadonlyArray<LaneDefinition> => {
  const labels = [...repositoryLabels]
    .sort((left, right) => left.localeCompare(right))
    .map((label) => GitHubLabelName.make(label));
  return labels.map((label) => ({
    lane: Lane.make({
      name: LaneName.make(label),
      sources: [LabelLaneSource.make({ label })],
    }),
    origin: "proposed",
  }));
};

const effectiveLanes = (
  repository: ManagedRepo,
  repositoryLabels: ReadonlyArray<string>,
): ReadonlyArray<LaneDefinition> =>
  repository.lanes.length > 0
    ? repository.lanes.map((lane) => ({ lane, origin: "authored" }))
    : proposedLanes(repositoryLabels);

const laneId = (definition: LaneDefinition): BoardLaneId =>
  BoardLaneId.make(`${definition.origin}:${definition.lane.name}`);

// GitHub matches label names ignoring case, as the label declarations do.
const labelLaneFor = (
  item: Pick<ProjectedItem, "labels">,
  lanes: ReadonlyArray<LaneDefinition>,
): LaneDefinition | undefined => {
  const itemLabels = new Set(item.labels.map(canonicalLabelName));
  return lanes.find(({ lane }) =>
    labelSources(lane.sources).some((label) => itemLabels.has(canonicalLabelName(label))),
  );
};

const stateLaneFor = (
  item: Pick<ProjectedItem, "state" | "labels">,
  lanes: ReadonlyArray<LaneDefinition>,
): LaneDefinition | undefined =>
  lanes.find(({ lane }) => stateSources(lane.sources).includes(item.state));

const laneFor = (
  item: Pick<ProjectedItem, "state" | "labels">,
  lanes: ReadonlyArray<LaneDefinition>,
): LaneDefinition | undefined =>
  isSettledItemState(item.state)
    ? stateLaneFor(item, lanes)
    : (labelLaneFor(item, lanes) ?? stateLaneFor(item, lanes));

/**
 * Returns the lane of a card whose newest open Run is `running`: the label lane that the current
 * Item's labels match, else the label lane that the labels of the Run's Event match. Returns
 * `undefined` if the current Item is closed or merged, or if neither set of labels matches a lane.
 */
const runningLaneFor = Effect.fn("Board.runningLane")(function* (
  repository: ManagedRepo,
  view: BoardTaskView,
  running: RunSummaryView,
  lanes: ReadonlyArray<LaneDefinition>,
  runEvents: ReadonlyMap<RunId, Event>,
) {
  const fields = {
    repository: repository.name,
    itemKey: view.itemKey,
    runId: running.id,
    loop: running.loop,
  };
  yield* Effect.annotateCurrentSpan(fields);
  if (isSettledItemState(view.state)) return undefined;
  const current = labelLaneFor(view, lanes);
  if (current !== undefined) {
    yield* Effect.logDebug("Placing the running card in the lane its Item's labels match", {
      ...fields,
      lane: current.lane.name,
    });
    return current;
  }
  const event = runEvents.get(running.id);
  if (event === undefined) {
    yield* Effect.logDebug(
      "No Event read for the card's running Run; placing it by its Item's state",
      fields,
    );
    return undefined;
  }
  const labels = yield* payloadLabels(kindStream(view.kind), event.payload).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning(
        "The running Run's Event has no labels to read; placing its card by its Item's state",
        { ...fields, eventId: event.id, errorTag: error._tag, message: error.message },
      ).pipe(Effect.as(Option.none())),
    ),
  );
  if (Option.isNone(labels)) return undefined;
  const lane = labelLaneFor({ labels: labels.value }, lanes);
  yield* Effect.logDebug(
    lane === undefined
      ? "No lane label when the card's running Run was triggered; placing it by its Item's state"
      : "Keeping the card in the lane its running Run was triggered from",
    { ...fields, lane: lane?.lane.name ?? "none" },
  );
  return lane;
});

/**
 * Returns the name of the label lane that `labels` match, among the lanes of `repository` as they
 * are now, or `None` if no lane has one of them as a source.
 */
export const labelsLane = (
  repository: ManagedRepo,
  repositoryLabels: ReadonlyArray<string>,
  labels: ReadonlyArray<GitHubLabelName>,
): Option.Option<LaneName> =>
  Option.fromNullishOr(
    labelLaneFor({ labels }, effectiveLanes(repository, repositoryLabels))?.lane.name,
  );

/**
 * Returns the name of the label lane that the labels in `payload` match, among the lanes of
 * `repository` as they are now: for the payload of a Run's Event, the lane the Run was triggered
 * from. The labels are read by the `labels` handler of the source of `stream`. Returns `None` if
 * they can't be read, as for a schedule tick, or if no lane has one of them as a source.
 */
export const payloadLane = Effect.fn("Board.payloadLane")(function* (
  sources: TriggerSources["Service"],
  repository: ManagedRepo,
  repositoryLabels: ReadonlyArray<string>,
  stream: StreamName,
  payload: Event["payload"],
) {
  const labels = yield* sources.labels(stream, payload).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logDebug("The Event's labels couldn't be read; it has no lane", {
        repository: repository.name,
        stream,
        errorTag: error._tag,
        message: error.message,
      }).pipe(Effect.as(Option.none())),
    ),
  );
  return Option.flatMap(labels, (labels) => labelsLane(repository, repositoryLabels, labels));
});

/**
 * Groups the repository's stored Items into Task cards and the cards into lanes. A card with a
 * running Run goes to the label lane that its current Item's labels match. If none matches, the
 * card stays in the lane its Run's trigger matched, read from `runEvents`. Each card also counts the
 * Runs of `openings` that opened its issues.
 */
export const projectBoard = Effect.fn("Board.project")(
  (
    repository: ManagedRepo,
    repositoryLabels: ReadonlyArray<string>,
    storedItems: ReadonlyArray<ItemProjection>,
    runs: ReadonlyArray<RunSummaryView>,
    pools: ReadonlyArray<PoolDescriptor>,
    cycleBlockedItems: ReadonlyArray<ItemKey> = [],
    itemLoops: ReadonlyMap<ItemKey, ReadonlyArray<LoopName>> = new Map(),
    runUsage: ReadonlyMap<RunId, RunUsageView> = new Map(),
    runEvents: ReadonlyMap<RunId, Event> = new Map(),
    attentionRuns: ReadonlySet<RunId> = new Set(),
    itemHistory: ReadonlyMap<ItemKey, ItemRunHistory> = new Map(),
    openings: IssueOpenings = new Map(),
  ): Effect.Effect<BoardView> =>
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ repository: repository.name });
      const results = yield* Effect.forEach(
        storedItems.filter(
          (item) =>
            isGitHubStream(item.stream) && Option.contains(item.repository, repository.name),
        ),
        (item) => projectedItem(repository.name, item).pipe(Effect.result),
      );
      const items: Array<ProjectedItem> = [];
      const failures: Array<BoardProjectionError> = [];
      for (const result of results) {
        if (Result.isSuccess(result)) {
          items.push(result.success);
          continue;
        }
        failures.push(result.failure);
        yield* Effect.logError("Item projection quarantined from Board; siblings continue", {
          repository: result.failure.repository,
          itemKey: result.failure.itemKey,
          errorTag: result.failure._tag,
          message: result.failure.message,
        });
      }
      const lanes = effectiveLanes(repository, repositoryLabels);
      const cards = taskCards(
        repository.name,
        items,
        runs,
        cycleBlockedItems,
        itemLoops,
        runUsage,
        pools,
        attentionRuns,
        itemHistory,
        openings,
      );
      yield* Effect.logDebug("Projected Task cards from linked Items", {
        repository: repository.name,
        items: items.length,
        tasks: cards.length,
        runs: runs.length,
        watchedTasks: cards.filter(({ view }) => view.loops.length > 0).length,
        runningTasks: cards.filter(({ running }) => running !== undefined).length,
      });
      const grouped = new Map<BoardLaneId, Array<BoardTaskView>>();
      for (const definition of lanes) grouped.set(laneId(definition), []);
      const unmatched: Array<BoardTaskView> = [];
      for (const { view, running } of cards) {
        const runningLane =
          running === undefined
            ? undefined
            : yield* runningLaneFor(repository, view, running, lanes, runEvents);
        const definition = runningLane ?? laneFor(view, lanes);
        if (definition === undefined) unmatched.push(view);
        else grouped.get(laneId(definition))?.push(view);
      }
      const sortItems = (values: Array<BoardTaskView>) =>
        values.sort((left, right) => right.number - left.number);
      return BoardView.make({
        failures,
        lanes: [
          ...lanes.map((definition) => {
            const labels = labelSources(definition.lane.sources);
            const items = sortItems(grouped.get(laneId(definition)) ?? []);
            const fields = {
              id: laneId(definition),
              name: definition.lane.name,
              sources: definition.lane.sources,
              origin: definition.origin,
              items,
              totalItems: items.length,
            } as const;
            return definition.origin === "authored" && labels.length > 0
              ? WritableBoardLaneView.make({ ...fields, origin: definition.origin, labels })
              : ReadOnlyBoardLaneView.make(fields);
          }),
          ReadOnlyBoardLaneView.make({
            id: BoardLaneId.make("fallback:unmapped"),
            name: LaneName.make("Unmapped"),
            sources: [],
            origin: "fallback",
            items: sortItems(unmatched),
            totalItems: unmatched.length,
          }),
        ],
      });
    }),
);

/**
 * Returns labels to add for `target` and labels to remove from the other authored lane sources in
 * `board`. Labels outside the authored lane map are preserved.
 */
export const labelMutationForBoardMove = (
  board: BoardView,
  target: WritableBoardLaneView,
): ItemLabelMutation => {
  const laneOwned = new Set(
    board.lanes
      .filter(({ origin }) => origin === target.origin)
      .flatMap(({ sources }) => labelSources(sources)),
  );
  const targetLabels = new Set(target.labels);
  return ItemLabelMutation.make({
    add: [...targetLabels].sort((left, right) => left.localeCompare(right)),
    remove: [...laneOwned]
      .filter((label) => !targetLabels.has(label))
      .sort((left, right) => left.localeCompare(right)),
  });
};
