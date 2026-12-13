import type { BoardMove, BoardView } from "@usine/api/board";
import type { LoadedInstance } from "@usine/config/instance";
import { boardRepositories } from "@usine/config/project";
import type { BillingPools } from "@usine/core/agent/pool";
import { canonicalRepositoryName } from "@usine/core/repository";
import type { ItemProjectionReader } from "@usine/engine/item-projection";
import type { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import type { RunReader } from "@usine/engine/run-reader";
import { Effect, Option } from "effect";
import { projectBoard } from "../board/projection.ts";
import { readBoardItems } from "../board/selection.ts";
import { readRunningEvents, runSummaryView, declaredWorkers } from "./projection.ts";
import {
  BoardItemNotFoundError,
  BoardLaneNotFoundError,
  BoardLaneReadOnlyError,
  BoardProjectNotFoundError,
} from "./errors.ts";

/** An exact ID takes precedence even when a writable lane has that ID as its name. */
export const resolveBoardLane = Effect.fn("Board.resolveLane")(function* (
  board: BoardView,
  { repository, item, toLane }: BoardMove,
) {
  yield* Effect.annotateCurrentSpan({ repository, item, lane: toLane });
  const byId = board.lanes.find(({ id }) => id === toLane);
  const requested: string = toLane;
  const named = byId === undefined ? board.lanes.filter(({ name }) => name === requested) : [];
  const target = byId ?? (named.length === 1 ? named[0] : undefined);
  if (target?._tag === "WritableBoardLane") return target;
  const destination = {
    repository,
    lane: toLane,
    writableLaneIds: board.lanes.flatMap((lane) =>
      lane._tag === "WritableBoardLane" ? [lane.id] : [],
    ),
  };
  if (target !== undefined) return yield* BoardLaneReadOnlyError.make(destination);
  return yield* BoardLaneNotFoundError.make({
    ...destination,
    ambiguous: named.length > 1,
  });
});

/** Checks a move against the current board without recording it or changing labels. */
export const prepareBoardMove = Effect.fn("Operator.prepareBoardMove")(function* (
  {
    items,
    repositoryLabels,
    reader,
    pools,
  }: {
    readonly items: ItemProjectionReader["Service"];
    readonly repositoryLabels: RepositoryLabelProjectionReader["Service"];
    readonly reader: RunReader["Service"];
    readonly pools: BillingPools["Service"];
  },
  instance: LoadedInstance,
  move: BoardMove,
) {
  yield* Effect.annotateCurrentSpan({
    repository: move.repository,
    item: move.item,
    lane: move.toLane,
  });
  const repository = boardRepositories(instance.config).find(
    ({ name }) => canonicalRepositoryName(name) === canonicalRepositoryName(move.repository),
  );
  if (repository === undefined) {
    return yield* BoardProjectNotFoundError.make({ repository: move.repository });
  }
  const [storedItems, labelProjection] = yield* Effect.all(
    [
      reader
        .list({ closedLimit: 0 })
        .pipe(Effect.flatMap((runs) => readBoardItems(items, repository.name, runs))),
      repositoryLabels.get(move.repository),
    ] as const,
    { concurrency: "unbounded" },
  );
  // Place each card as the Board does, so the move records the lane that the card left.
  const summaries = yield* reader.forItems(storedItems.map(({ itemKey }) => itemKey));
  const runEvents = yield* readRunningEvents(reader, summaries);
  const runWorkers = declaredWorkers(instance.config.workers);
  const board = yield* projectBoard(
    repository,
    Option.match(labelProjection, {
      onNone: () => [],
      onSome: ({ labels }) => labels.map(({ name }) => name),
    }),
    storedItems,
    // Placement reads no pause state, so these views leave every Loop unpaused.
    summaries.map((summary) => runSummaryView(summary, new Set(), runWorkers)),
    pools,
    [],
    new Map(),
    new Map(),
    runEvents,
  );
  const source = board.lanes.find(({ items: laneItems }) =>
    laneItems.some(({ items }) => items.some(({ number }) => number === move.item)),
  );
  const movedItem = storedItems.find(({ ordinal }) => ordinal === move.item);
  if (source === undefined || movedItem === undefined) {
    return yield* BoardItemNotFoundError.make({ repository: move.repository, item: move.item });
  }
  const target = yield* resolveBoardLane(board, move);
  return { board, source, target, movedItem };
});
