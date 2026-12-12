import { UsineApi } from "@usine/api";
import {
  PagedBoardView,
  ReadOnlyBoardLaneView,
  WritableBoardLaneView,
  type BoardLaneView,
} from "@usine/api/board";
import {
  AttentionView,
  FactoryOverview,
  NavigationProjectView,
  NavigationView,
  NeedsSetupNavigationView,
  ProjectBoardView,
  ProjectView,
  ReadyNavigationView,
  TaskIdentityView,
} from "@usine/api/overview";
import { TaskPageView, type TaskView } from "@usine/api/task";
import { isSettledItemState, ProjectId, repositoryProjectSlug } from "@usine/core/project";
import { Schema, Struct } from "effect";

/**
 * Builders of the views group's answers from the full reads that fixtures build, as the server
 * derives them in `apps/server/src/changes/reads.ts`. The browser test commands in
 * `vitest.config.ts` load this module in Node, so it imports only packages.
 */

/** Returns the ID of `project`, as `projectId` in `~/lib/overview` does. */
const projectIdOf = (project: Pick<ProjectView, "id" | "repository">): ProjectId =>
  project.id ?? ProjectId.make(repositoryProjectSlug(project.repository));

/** Returns what navigation shows of `overview`: the projects' runs and card identities, no boards. */
export const navigationView = (overview: FactoryOverview): NavigationView => {
  const values = {
    loops: overview.loops,
    identities: overview.projects.flatMap(({ board }) =>
      board.lanes.flatMap(({ items }) => items.map((item) => TaskIdentityView.make(item))),
    ),
    projects: overview.projects.map((project) =>
      NavigationProjectView.make(Struct.omit(project, ["board", "labels"])),
    ),
    webPages: overview.webPages,
  };
  return overview._tag === "Ready"
    ? ReadyNavigationView.make(values)
    : NeedsSetupNavigationView.make({ ...values, errorTag: overview.errorTag });
};

/** Returns the attention entries of `overview`. */
export const attentionView = (overview: Pick<FactoryOverview, "needsYou" | "dismissedNeeds">) =>
  AttentionView.make({ needsYou: overview.needsYou, dismissedNeeds: overview.dismissedNeeds });

/** Whether the server's board read counts `lane`: every source is a closed or merged state. */
const historyLane = (lane: BoardLaneView): boolean =>
  lane.sources.length > 0 &&
  lane.sources.every((source) => "state" in source && isSettledItemState(source.state));

/** Returns `lane` with its card count instead of its cards. */
const countedLane = (lane: BoardLaneView): BoardLaneView =>
  lane._tag === "ReadOnlyBoardLane"
    ? ReadOnlyBoardLaneView.make({ ...lane, items: [] })
    : WritableBoardLaneView.make({ ...lane, items: [] });

/**
 * Returns `project` as its board page reads it. Every lane lists its cards, so no column reads its
 * cards page by page; with `counted`, the lanes of closed and merged items are counted instead, as
 * the server's board read does.
 */
export const projectBoardView = (
  project: ProjectView,
  { counted = false }: { readonly counted?: boolean } = {},
): ProjectBoardView =>
  ProjectBoardView.make({
    ...project,
    board: PagedBoardView.make({
      failures: project.board.failures,
      cardedItemKeys: project.board.lanes.flatMap(({ items }) =>
        items.flatMap(({ items }) => items.map(({ itemKey }) => itemKey)),
      ),
      lanes: project.board.lanes.map((lane) =>
        counted && historyLane(lane) ? countedLane(lane) : lane,
      ),
    }),
  });

/** Returns `task` as its page first reads it: its newest 25 runs and the identities of every run. */
export const taskPageView = (task: TaskView): TaskPageView =>
  TaskPageView.make({
    ...task,
    runs: task.runs.slice(0, 25),
    commentRuns: task.runs.map(({ id, repository, itemKey, loop }) => ({
      id,
      repository,
      itemKey,
      loop,
    })),
  });

/** The answer of a views group read of the overview or of a project. */
const ViewAnswer = Schema.Union([
  NavigationView,
  AttentionView,
  FactoryOverview,
  ProjectBoardView,
  ProjectView,
]);
/** The encoded JSON answer of a views group read of the overview or of a project. */
export type ViewAnswer = typeof ViewAnswer.Encoded;

/** The encoded JSON answers of the views group, for fetch mocks. */
const encodeNavigation = (overview: FactoryOverview) =>
  Schema.encodeSync(NavigationView)(navigationView(overview));
export const encodeAttention = (overview: Pick<FactoryOverview, "needsYou" | "dismissedNeeds">) =>
  Schema.encodeSync(AttentionView)(attentionView(overview));
export const encodeOverview = (overview: FactoryOverview) =>
  Schema.encodeSync(FactoryOverview)(overview);
export const encodeProjectBoard = (
  project: ProjectView,
  options?: { readonly counted?: boolean },
) => Schema.encodeSync(ProjectBoardView)(projectBoardView(project, options));
export const encodeProject = (project: ProjectView) => Schema.encodeSync(ProjectView)(project);
export const encodeTaskPage = (task: TaskView) =>
  Schema.encodeSync(TaskPageView)(taskPageView(task));

/**
 * Returns the answer of the views group's read at `pathname` from the full `overview`: navigation,
 * attention, the whole overview, a project's board page, or a whole project. Returns `undefined`
 * for any other path, or for a project that `overview` doesn't have.
 */
export const overviewViewAnswer = (
  overview: FactoryOverview,
  pathname: string,
): ViewAnswer | undefined => {
  switch (pathname) {
    case UsineApi.groups.views.endpoints.navigation.path:
      return encodeNavigation(overview);
    case UsineApi.groups.views.endpoints.attention.path:
      return encodeAttention(overview);
    case UsineApi.groups.views.endpoints.overview.path:
      return encodeOverview(overview);
  }
  const match = /^\/api\/views\/projects\/([^/]+)(\/board)?$/u.exec(pathname);
  if (match === null) return undefined;
  const id = decodeURIComponent(match[1] ?? "");
  const project = overview.projects.find((project) => projectIdOf(project) === id);
  if (project === undefined) return undefined;
  return match[2] === undefined ? encodeProject(project) : encodeProjectBoard(project);
};
