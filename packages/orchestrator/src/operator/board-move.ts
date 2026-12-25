import type { BoardMoveWriter } from "@usine/engine/board-moves";
import type { GitHubIdentity } from "@usine/github/identity";
import { accountOf } from "../activity/account.ts";
import { plainText } from "@usine/core/message";
import { toApiError } from "./api-errors.ts";
import type { WriteOperation } from "./operations/declarations.ts";
import { CallRefusedError, type WriteResolution } from "./operations/resolution.ts";
import { BoardMove, CreateIssue, type BoardView, writableLaneIds } from "@usine/api/board";
import type { LoadedInstance } from "@usine/config/instance";
import { boardRepositories } from "@usine/config/project";
import type { BillingPools } from "@usine/core/agent/pool";
import { canonicalRepositoryName } from "@usine/core/repository";
import type { ItemProjectionReader } from "@usine/engine/item-projection";
import type {
  RepositoryLabelProjection,
  RepositoryLabelProjectionReader,
} from "@usine/engine/repository-label-projection";
import type { RunReader } from "@usine/engine/run-reader";
import { Effect, Option, Schema, String } from "effect";
import { projectBoard } from "../board/projection.ts";
import { readBoardItems } from "../board/selection.ts";
import { readRunningEvents, runSummaryView, declaredWorkers } from "./projection.ts";
import {
  RepositoryNotInProjectError,
  BoardItemNotFoundError,
  BoardLaneNotFoundError,
  BoardLaneReadOnlyError,
  BoardProjectNotFoundError,
} from "./errors.ts";

/** An exact ID takes precedence even when a writable lane has that ID as its name. */
export const resolveBoardLane = Effect.fn("Board.resolveLane")(function* (
  board: BoardView,
  { repository, toLane }: Pick<BoardMove, "repository" | "toLane">,
) {
  yield* Effect.annotateCurrentSpan({ repository, lane: toLane });
  const byId = board.lanes.find(({ id }) => id === toLane);
  const named =
    byId === undefined ? board.lanes.filter(({ name }) => String.Equivalence(name, toLane)) : [];
  const target = byId ?? (named.length === 1 ? named[0] : undefined);
  if (target?._tag === "WritableBoardLane") return target;
  const destination = {
    repository,
    lane: toLane,
    writableLaneIds: writableLaneIds(board),
  };
  if (target !== undefined) return yield* BoardLaneReadOnlyError.make(destination);
  return yield* BoardLaneNotFoundError.make({
    ...destination,
    ambiguous: named.length > 1,
  });
});

export interface BoardReaders {
  readonly items: ItemProjectionReader["Service"];
  readonly repositoryLabels: RepositoryLabelProjectionReader["Service"];
  readonly reader: RunReader["Service"];
  readonly pools: BillingPools["Service"];
}

const boardRepository = (instance: LoadedInstance, name: BoardMove["repository"]) =>
  boardRepositories(instance.config).find(
    (repo) => canonicalRepositoryName(repo.name) === canonicalRepositoryName(name),
  );

/** Checks project membership even without a lane. A new item has no source card to place. */
export const prepareIssue = Effect.fn("Operator.prepareIssue")(function* (
  { repositoryLabels, pools }: BoardReaders,
  instance: LoadedInstance,
  input: CreateIssue,
) {
  const { project, repository, toLane } = input;
  yield* Effect.annotateCurrentSpan({ project, repository, lane: toLane });
  const repo = boardRepository(instance, repository);
  if (
    repo === undefined ||
    !instance.config.projects.some((p) => p.id === project && p.includes(repository))
  ) {
    return yield* RepositoryNotInProjectError.make({ project, repository });
  }
  if (toLane === undefined)
    return { issue: CreateIssue.make({ ...input, repository: repo.name }), labels: [] };
  const catalog = yield* repositoryLabels.get(repo.name);
  const board = yield* projectBoard(repo, labelNames(catalog), [], [], pools);
  const target = yield* resolveBoardLane(board, { repository: repo.name, toLane });
  return {
    issue: CreateIssue.make({ ...input, repository: repo.name, toLane: target.id }),
    labels: target.labels,
  };
});

const labelNames = (projection: Option.Option<RepositoryLabelProjection>) =>
  Option.match(projection, {
    onNone: () => [],
    onSome: ({ labels }) => labels.map(({ name }) => name),
  });

/** Checks a move against the current board without recording it or changing labels. */
export const prepareBoardMove = Effect.fn("Operator.prepareBoardMove")(function* (
  { items, repositoryLabels, reader, pools }: BoardReaders,
  instance: LoadedInstance,
  move: BoardMove,
) {
  yield* Effect.annotateCurrentSpan({
    repository: move.repository,
    item: move.item,
    lane: move.toLane,
  });
  const repository = boardRepository(instance, move.repository);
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
    labelNames(labelProjection),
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

/** Checks board writes after the member's read access has been established. */
export const resolveBoardRequest = Effect.fn("Operator.resolveBoardRequest")(function* <
  K extends WriteOperation,
>(boardReaders: BoardReaders, instance: LoadedInstance, resolved: WriteResolution<K>) {
  const input = resolved.request.input;
  if (Schema.is(CreateIssue)(input)) {
    const { issue } = yield* prepareIssue(boardReaders, instance, input).pipe(
      Effect.tapError((error) =>
        Effect.logInfo("Supervisor issue creation refused", {
          repository: input.repository,
          project: input.project,
          lane: input.toLane,
          errorTag: error._tag,
        }),
      ),
      Effect.mapError((error) =>
        CallRefusedError.make({
          message: plainText(toApiError(error, resolved.request.operation).message),
        }),
      ),
    );
    return { ...resolved, request: { ...resolved.request, input: issue } };
  }
  if (!Schema.is(BoardMove)(input)) return resolved;
  const { target } = yield* prepareBoardMove(boardReaders, instance, input).pipe(
    Effect.tapError((error) =>
      Effect.logInfo("Supervisor board move refused", {
        repository: input.repository,
        item: input.item,
        lane: input.toLane,
        errorTag: error._tag,
        message: error.message,
      }),
    ),
    Effect.mapError((error) =>
      CallRefusedError.make({
        message: plainText(toApiError(error, resolved.request.operation).message),
      }),
    ),
  );
  return {
    ...resolved,
    request: {
      ...resolved.request,
      input: BoardMove.make({ repository: input.repository, item: input.item, toLane: target.id }),
    },
  };
});

/**
 * Returns the account that a move's label requests act as. When usine can't read it, returns only
 * its type, so that the move goes on.
 */
export const boardMoveWriter = Effect.fn("Operator.boardMoveWriter")(function* ({
  kind,
  writer,
}: GitHubIdentity["Service"]) {
  return yield* writer.pipe(
    Effect.map((own): BoardMoveWriter => {
      const { type, login } = accountOf(own);
      return { type, login: Option.some(login) };
    }),
    Effect.catch((error) =>
      Effect.logWarning("Could not read usine's GitHub account for the record of a Board move", {
        errorTag: error._tag,
      }).pipe(
        Effect.as<BoardMoveWriter>({
          type: kind === "app" ? "Bot" : "User",
          login: Option.none(),
        }),
      ),
    ),
  );
});
