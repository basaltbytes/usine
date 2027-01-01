import { Permissions } from "@usine/orchestrator/conversation/permissions";
import {
  configurationEntityTextPage,
  configurationRevisionChangePage,
  permitsSomewhere,
} from "@usine/orchestrator/operator/http";
import { RequestPermissions } from "@usine/core/access";
import { conversationPermissions } from "@usine/api/permissions";
import { requestCaller } from "../auth/caller.ts";
import {
  ConfigurationNotFound,
  LaneNotFound,
  ProjectNotFound,
  StoreFailed,
} from "@usine/api/errors";
import type { FactoryOverview } from "@usine/api/overview";
import { apiError } from "@usine/api/messages";
import type { ActivityLogQuery } from "@usine/api/operator";
import type {
  ConfigurationChangeCursor,
  ConfigurationEntityRequest,
} from "@usine/api/configuration";
import type { TranscriptRequest } from "@usine/api/transcript";
import type { ConfigurationRevisionNumber } from "@usine/config/configuration";
import { type BoardLaneId, laneErrorData, writableLaneIds } from "@usine/api/board";
import type { GitHubItemNumber } from "@usine/github/item";
import type { ProjectId } from "@usine/core/project";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import {
  withPermissionRequests,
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
  personalTaskSummary,
  personalWorkers,
  type Viewer,
} from "@usine/orchestrator/operator";
import { Effect, Option } from "effect";
import { ceilingAdmits, listsPluginOperation } from "../auth/model.ts";
import { RequestMember, RequestOperations, RequestPluginOperations } from "../auth/request.ts";
import {
  attentionView,
  boundedDesk,
  navigationView,
  overviewSummary,
  projectBoard,
  projectSummary,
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
      const listed = yield* RequestPluginOperations;
      const member = yield* RequestMember;
      const viewer = yield* operator.value.viewer({
        admits: (id) => ceilingAdmits(ceiling, id),
        lists: (operation) => listsPluginOperation(listed, operation),
        member: Option.isSome(member),
      });
      return personal(viewer, value);
    });

/** The cards in one page of a lane. */
const LANE_PAGE_CARDS = 50;
/** The runs in one page of a task's runs. */
const TASK_RUNS_PAGE = 25;

/** Serves `GET /api/workers`: the configured Workers for the caller, and the removed ones. */
export const workersRead = fromOperator((operator) => operator.configuration).pipe(
  Effect.flatMap(({ workers, removedWorkers }) =>
    forCaller(personalWorkers)(workers).pipe(
      Effect.map((personal) => ({ workers: personal, removedWorkers })),
    ),
  ),
);

const overviewWithRequests = Effect.gen(function* () {
  const overview = yield* fromOperator((operator) => operator.overview);
  if (overview._tag !== "Ready") return overview;
  const permissions = yield* Effect.serviceOption(Permissions);
  const member = yield* requestCaller;
  if (Option.isNone(permissions) || Option.isNone(member)) return overview;
  const ceiling = yield* RequestOperations;
  const grants = yield* RequestPermissions;
  if (
    !ceilingAdmits(ceiling, "conversation.answerRequest") ||
    !ceilingAdmits(ceiling, "conversation.conversation") ||
    !permitsSomewhere(grants, conversationPermissions.answerRequest)
  )
    return overview;
  const waiting = yield* permissions.value
    .waiting(member.value)
    .pipe(
      Effect.mapError(({ operation }) => apiError(StoreFailed, { store: "permission", operation })),
    );
  return withPermissionRequests(overview, waiting);
});

/** Serves `GET /api/views/overview`: the whole overview for the caller. */
export const fullOverviewRead = overviewWithRequests.pipe(
  Effect.flatMap(forCaller(personalOverview)),
);

/** Serves `GET /api/configuration/plugins`: the instance's plugins, with their `can` for the caller. */
export const pluginsRead = fromOperator((operator) => operator.plugins).pipe(
  Effect.flatMap(forCaller(personalPlugins)),
);

/** Serves `GET /api/overview`: the overview's summary for the caller. */
export const overviewRead = Effect.map(fullOverviewRead, overviewSummary);

/** Serves `GET /api/views/navigation`: what navigation shows, for the caller. */
export const navigationRead = Effect.map(fullOverviewRead, navigationView);

/** Serves `GET /api/views/attention`: the attention entries for the caller. */
export const attentionRead = Effect.map(fullOverviewRead, attentionView);

/** Serves `GET /api/activity`: a page of the activity log. */
export const activityRead = (query: ActivityLogQuery) =>
  fromOperator((operator) => operator.activity(query)).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(apiError(ProjectNotFound, { project: query.project ?? "" })),
        onSome: Effect.succeed,
      }),
    ),
  );

const findProject = (id: ProjectId) => (overview: FactoryOverview) => {
  const project = overview.projects.find((candidate) => candidate.id === id);
  return project === undefined
    ? Effect.fail(apiError(ProjectNotFound, { project: id }))
    : Effect.succeed(project);
};

/** Serves `GET /api/views/projects/:project`: the whole project for the caller. */
export const fullProjectRead = (id: ProjectId) =>
  overviewWithRequests.pipe(
    Effect.flatMap(findProject(id)),
    Effect.flatMap(forCaller(personalProject)),
  );

/** Serves `GET /api/projects/:project`: the project's summary for the caller. */
export const projectRead = (id: ProjectId) => Effect.map(fullProjectRead(id), projectSummary);

/** Serves `GET /api/views/projects/:project/board`: the project's board page for the caller. */
export const projectBoardRead = (id: ProjectId) => Effect.map(fullProjectRead(id), projectBoard);

/** Serves the page of a project lane's cards from `offset`, for the caller. */
export const laneItemsRead = (project: ProjectId, laneId: BoardLaneId, offset: number) =>
  fromOperator((operator) => operator.overview).pipe(
    Effect.flatMap(findProject(project)),
    Effect.flatMap(({ board }) => {
      const lane = board.lanes.find(({ id }) => id === laneId);
      if (lane === undefined)
        return Effect.fail(
          apiError(LaneNotFound, {
            ...laneErrorData(laneId, writableLaneIds(board)),
            reason: "missing",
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

/** Reads the summary of the task of `item` for the caller, with its newest runs that fit. */
export const taskRead = (repository: RepositoryName, item: GitHubItemNumber) =>
  fromOperator((operator) => operator.taskSummary(repository, item)).pipe(
    Effect.flatMap(forCaller(personalTaskSummary)),
    Effect.map(taskSummary),
  );

/** Reads the task of `item` with every run and their results, for the caller. */
export const taskHistoryRead = (repository: RepositoryName, item: GitHubItemNumber) =>
  fromOperator((operator) => operator.task(repository, item)).pipe(
    Effect.flatMap(forCaller(personalTask)),
  );

/** Reads the task of `item` as its page first shows it, for the caller. */
export const taskPageRead = (repository: RepositoryName, item: GitHubItemNumber) =>
  Effect.map(taskHistoryRead(repository, item), taskPage);

/** Serves the page of a task's runs from `offset`, each with its `can` for the caller. */
export const taskRunsRead = (repository: RepositoryName, item: GitHubItemNumber, offset: number) =>
  Effect.gen(function* () {
    const task = yield* fromOperator((operator) => operator.taskSummary(repository, item));
    const page = pageOf(task.runs, offset, TASK_RUNS_PAGE);
    const runs = yield* forCaller(personalRuns)(page.entries);
    return { runs, total: page.total, nextOffset: page.nextOffset };
  });

/** Serves `GET /api/runs/:runId`: the run's brief for the caller. */
export const runRead = (runId: RunId) =>
  fromOperator((operator) => operator.brief(runId)).pipe(
    Effect.flatMap(forCaller(personalRunBrief)),
  );

/** Serves `GET /api/views/runs/:runId`: the run's detail with the transcript page of `request`. */
export const runDetailRead = (runId: RunId, request: TranscriptRequest) =>
  fromOperator((operator) => operator.detail(runId, request)).pipe(
    Effect.flatMap(forCaller(personalRunDetail)),
  );

/** Serves the merge check of a pull request for the caller. */
export const mergeCheckRead = (
  repository: RepositoryName,
  pullRequest: GitHubItemNumber,
  head: Option.Option<CommitSha>,
) =>
  fromOperator((operator) => operator.mergeCheck(repository, pullRequest, head)).pipe(
    Effect.flatMap(forCaller(personalMergeCheck)),
  );

/** Serves `GET /api/views/configuration`: the configuration editor's view for the caller. */
export const fullConfigurationRead = fromOperator((operator) => operator.configuration).pipe(
  Effect.flatMap(forCaller(personalConfiguration)),
);

/** Serves `GET /api/configuration`: the configuration's summary for the caller. */
export const configurationRead = Effect.map(fullConfigurationRead, configurationSummary);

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

/** Serves the page of a configuration entity's text from `offset`. */
export const entityTextRead = (request: ConfigurationEntityRequest, offset: number) =>
  fromConfiguration((editor) => editor.entity(request)).pipe(
    Effect.map((entity) => configurationEntityTextPage(entity, offset)),
  );

/** Serves the page of a configuration revision's changes that starts at `cursor`. */
export const revisionChangeRead = Effect.fn("Http.configurationRevisionChanges")(function* (
  number: ConfigurationRevisionNumber,
  project: Option.Option<ProjectId>,
  cursor: ConfigurationChangeCursor,
) {
  yield* Effect.annotateCurrentSpan({ revision: number, change: cursor.change });
  const revision = yield* fromConfiguration((editor) => editor.revisionDetail(number, project));
  const page = configurationRevisionChangePage(revision, cursor);
  if (Option.isSome(page)) return page.value;
  const total = revision.changes.length;
  yield* Effect.logInfo("The configuration revision has no such change", {
    revision: number,
    change: cursor.change,
    total,
  });
  return yield* apiError(ConfigurationNotFound, {
    detail: `Change ${cursor.change} was not found. Configuration revision ${number} has ${total} ${total === 1 ? "change" : "changes"}, numbered from 0.`,
  });
});

/** Serves `GET /api/views/desk`: the whole desk for the caller. */
export const fullDeskRead = fromOperator((operator) => operator.desk).pipe(
  Effect.flatMap(forCaller(personalDesk)),
);

/** Serves `GET /api/desk`: the desk in one page, for the caller. */
export const deskRead = Effect.map(fullDeskRead, boundedDesk);
