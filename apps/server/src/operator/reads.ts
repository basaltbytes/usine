import { OperatorHttpError } from "@usine/api/operator";
import type { ConfigurationEntityRequest } from "@usine/api/configuration";
import type { TranscriptRequest } from "@usine/api/transcript";
import type { ConfigurationRevisionNumber } from "@usine/config/configuration";
import type { BoardLaneId } from "@usine/api/board";
import type { ItemNumber } from "@usine/core/item";
import type { ProjectId } from "@usine/core/project";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import {
  configurationSummary,
  Operator,
  pageOf,
  personalCards,
  personalConfiguration,
  personalDesk,
  personalEntity,
  personalMergeCheck,
  personalOverview,
  personalPlugins,
  personalProject,
  personalRevision,
  personalRunBrief,
  personalRunDetail,
  personalRuns,
  personalTask,
  personalWorkers,
  type Viewer,
} from "@usine/orchestrator/operator";
import { Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http";
import { ceilingAdmits } from "../auth/model.ts";
import { RequestMember, RequestOperations } from "../auth/request.ts";
import {
  attentionOverview,
  boundedDesk,
  pagedBoard,
  projectSummary,
  shellOverview,
  summaryOverview,
  taskPage,
  taskSummary,
} from "../changes/reads.ts";
import { fromConfiguration } from "../configuration/http.ts";
import { fromOperator } from "./failure.ts";

/**
 * Returns `value` with each `can` that it holds for the caller, by `personal`: an entry keeps what
 * the object's state gives only when the caller has the operation's permission on the object's
 * scope and their credential may call the operation. Without an Operator, as in setup mode,
 * returns `value` as it is.
 */
const forCaller =
  <A>(personal: (viewer: Viewer, value: A) => A) =>
  (value: A) =>
    Effect.gen(function* () {
      const operator = yield* Effect.serviceOption(Operator);
      if (Option.isNone(operator)) return value;
      const ceiling = yield* RequestOperations;
      const member = yield* RequestMember;
      const viewer = yield* operator.value.viewer({
        admits: (id) => ceilingAdmits(ceiling, id),
        member: Option.isSome(member),
      });
      return personal(viewer, value);
    });

/** The cards in one page of a lane. */
const LANE_PAGE_CARDS = 50;
/** The runs in one page of a task's runs. */
const TASK_RUNS_PAGE = 25;

/** The representation that the request names in `X-Usine-View`, if any. */
export const requestedView = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => request.headers["x-usine-view"],
);

/** Serves `GET /api/workers`: the configured Workers for the caller, and the removed ones. */
export const workersRead = fromOperator((operator) => operator.configuration).pipe(
  Effect.flatMap(({ workers, removedWorkers }) =>
    forCaller(personalWorkers)(workers).pipe(
      Effect.map((personal) => ({ workers: personal, removedWorkers })),
    ),
  ),
);

/** Serves `GET /api/configuration/plugins`: the instance's plugins, with their `can` for the caller. */
export const pluginsRead = fromOperator((operator) => operator.plugins).pipe(
  Effect.flatMap(forCaller(personalPlugins)),
);

/** Serves `GET /api/overview` for the caller, in the representation that the request names. */
export const overviewRead = Effect.gen(function* () {
  const view = yield* requestedView;
  const overview = yield* fromOperator((operator) => operator.overview).pipe(
    Effect.flatMap(forCaller(personalOverview)),
  );
  return view === "shell"
    ? shellOverview(overview)
    : view === "attention"
      ? attentionOverview(overview)
      : view === "full"
        ? overview
        : summaryOverview(overview);
});

/** Serves `GET /api/projects/:project` for the caller, in the representation that it names. */
export const projectRead = (id: ProjectId) =>
  fromOperator((operator) => operator.overview).pipe(
    Effect.flatMap((overview) => {
      const project = overview.projects.find((candidate) => candidate.id === id);
      return project === undefined
        ? Effect.fail(
            OperatorHttpError.make({
              error: "BoardProjectNotFoundError",
              message: `Project ${id} was not found.`,
            }),
          )
        : Effect.zipWith(requestedView, forCaller(personalProject)(project), (view, personal) =>
            view === "board"
              ? pagedBoard(personal)
              : view === "full"
                ? personal
                : projectSummary(personal),
          );
    }),
  );

/** Serves the page of a project lane's cards from `offset`, for the caller. */
export const laneItemsRead = (project: ProjectId, laneId: BoardLaneId, offset: number) =>
  fromOperator((operator) => operator.overview).pipe(
    Effect.flatMap((overview) => {
      const lane = overview.projects
        .find(({ id }) => id === project)
        ?.board.lanes.find(({ id }) => id === laneId);
      if (lane === undefined)
        return Effect.fail(
          OperatorHttpError.make({
            error: "BoardLaneNotFoundError",
            message: "The project lane was not found.",
          }),
        );
      const page = pageOf(lane.items, offset, LANE_PAGE_CARDS);
      return Effect.map(forCaller(personalCards)(page.entries), (items) => ({
        items,
        total: page.total,
        nextOffset: page.nextOffset,
      }));
    }),
  );

/**
 * Reads the task of `item` for the caller, in the representation that the request names: the web
 * UI's task page for `task`, every run and its results for `full`, and the summary otherwise.
 */
export const taskRead = (repository: RepositoryName, item: ItemNumber) =>
  Effect.gen(function* () {
    const view = yield* requestedView;
    const depth = view === "task" || view === "full" ? "results" : "summary";
    const task = yield* fromOperator((operator) => operator.task(repository, item, depth)).pipe(
      Effect.flatMap(forCaller(personalTask)),
    );
    return view === "task" ? taskPage(task) : view === "full" ? task : taskSummary(task);
  });

/** Serves the page of a task's runs from `offset`, each with its `can` for the caller. */
export const taskRunsRead = (repository: RepositoryName, item: ItemNumber, offset: number) =>
  Effect.gen(function* () {
    const task = yield* fromOperator((operator) => operator.task(repository, item, "summary"));
    const page = pageOf(task.runs, offset, TASK_RUNS_PAGE);
    const runs = yield* forCaller(personalRuns)(page.entries);
    return { runs, total: page.total, nextOffset: page.nextOffset };
  });

/**
 * Serves `GET /api/runs/:runId` for the caller: the run's detail with `X-Usine-View: full`, and
 * its brief otherwise. The brief takes no transcript cursor.
 */
export const runRead = (runId: RunId, request: TranscriptRequest) =>
  Effect.gen(function* () {
    if ((yield* requestedView) === "full")
      return yield* fromOperator((operator) => operator.detail(runId, request)).pipe(
        Effect.flatMap(forCaller(personalRunDetail)),
      );
    if (request._tag !== "ColdTranscriptRequest")
      return yield* OperatorHttpError.make({
        error: "InvalidRequestError",
        message:
          "The transcript cursors of detail need `X-Usine-View: full`. Read a transcript page by page with runTranscript.",
      });
    return yield* fromOperator((operator) => operator.brief(runId)).pipe(
      Effect.flatMap(forCaller(personalRunBrief)),
    );
  });

/** Serves the merge check of a pull request for the caller. */
export const mergeCheckRead = (
  repository: RepositoryName,
  pullRequest: ItemNumber,
  head: Option.Option<CommitSha>,
) =>
  fromOperator((operator) => operator.mergeCheck(repository, pullRequest, head)).pipe(
    Effect.flatMap(forCaller(personalMergeCheck)),
  );

/** Serves the configuration for the caller, in the representation that the request names. */
export const configurationRead = Effect.gen(function* () {
  const configuration = yield* fromOperator((operator) => operator.configuration).pipe(
    Effect.flatMap(forCaller(personalConfiguration)),
  );
  return (yield* requestedView) === "full" ? configuration : configurationSummary(configuration);
});

/** Serves a configuration revision with its changes, and whether the caller may revert it. */
export const revisionRead = (
  number: ConfigurationRevisionNumber,
  project: Option.Option<ProjectId>,
) =>
  fromConfiguration((editor) => editor.revisionDetail(number, project)).pipe(
    Effect.flatMap(forCaller(personalRevision)),
  );

/** Serves a configuration entity, and whether the caller may replace or delete it. */
export const entityRead = (request: ConfigurationEntityRequest) =>
  fromConfiguration((editor) => editor.entity(request)).pipe(
    Effect.flatMap(forCaller(personalEntity)),
  );

/** Serves the desk for the caller, in the representation that the request names. */
export const deskRead = Effect.gen(function* () {
  const desk = yield* fromOperator((operator) => operator.desk).pipe(
    Effect.flatMap(forCaller(personalDesk)),
  );
  return (yield* requestedView) === "full" ? desk : boundedDesk(desk);
});
