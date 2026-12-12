import { StoreFailed } from "./errors/errors.ts";
import {
  observationErrors,
  projectErrors,
  pullRequestFilesErrors,
  taskErrors,
} from "./operator/errors.ts";
import { PullRequestNumber } from "@usine/core/item";
import { FileChanges } from "@usine/core/files";
import { ProjectId } from "@usine/core/project";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { StaleOn, staleOn } from "./changes.ts";
import { ConfigurationView } from "./configuration/view.ts";
import { DeskView } from "./desk.ts";
import { describeFileChangesQuery, fileChangesParams, FileChangesQuery } from "./operator/files.ts";
import { OperatorHttpPolicy } from "./operator/policy.ts";
import { repositoryPart, staleOnRepositoryItems } from "./operator/reads.ts";
import { runParams } from "./operator/requests.ts";
import { transcriptCursors, transcriptQuery } from "./operator/transcript.ts";
import {
  AttentionView,
  FactoryOverview,
  NavigationView,
  ProjectBoardView,
  ProjectView,
} from "./overview.ts";
import { RunDetailView } from "./run/view.ts";
import { TaskPageView, TaskView } from "./task/task.ts";

const projectParams = { project: ProjectId };
const projectStaleness = staleOn({ kind: "project", param: "project" }, { kind: "configuration" });
const taskParams = {
  owner: repositoryPart,
  repository: repositoryPart,
  item: Schema.FiniteFromString.pipe(Schema.decodeTo(PullRequestNumber)),
};

/**
 * The `operator` read that each view replaces, by OpenAPI operation ID. A device token's operation
 * ceiling that lists the read also admits its views, so a token issued before the views existed
 * reads the same data through them.
 */
export const viewReads = {
  "views.navigation": "operator.overview",
  "views.attention": "operator.overview",
  "views.overview": "operator.overview",
  "views.projectBoard": "operator.project",
  "views.project": "operator.project",
  "views.taskPage": "operator.task",
  "views.taskHistory": "operator.task",
  "views.pullRequestFiles": "operator.pullRequestFiles",
  "views.run": "operator.detail",
  "views.configuration": "operator.configuration",
  "views.desk": "operator.desk",
} as const satisfies Readonly<Record<string, string>>;

/**
 * The screens of a client, one endpoint each, with the shape that the screen draws. Each needs the
 * `read` permission, and none is an MCP tool: an agent reads the bounded `operator` reads instead.
 */
export const ViewsGroup = HttpApiGroup.make("views")
  .annotate(OpenApi.Title, "Views")
  .annotate(
    OpenApi.Description,
    "The screens of a client, one endpoint each. Each returns the whole shape that its screen draws, so an answer can be large; an agent reads the bounded operator reads instead.",
  )
  .add(
    HttpApiEndpoint.get("navigation", "/api/views/navigation", {
      error: observationErrors,
      success: NavigationView,
    })
      .annotate(StaleOn, staleOn({ kind: "navigation" }, { kind: "configuration" }))
      .annotate(OpenApi.Summary, "Read navigation")
      .annotate(
        OpenApi.Description,
        "Returns each project with its runs, the identities of its task cards, the loops, and whether the instance is set up, without boards or attention entries.",
      ),
    HttpApiEndpoint.get("attention", "/api/views/attention", {
      error: observationErrors,
      success: AttentionView,
    })
      .annotate(StaleOn, staleOn({ kind: "attention" }))
      .annotate(OpenApi.Summary, "Read the attention entries")
      .annotate(
        OpenApi.Description,
        "Returns the entries that need the operator's attention, and those dismissed for their current revision.",
      ),
    HttpApiEndpoint.get("overview", "/api/views/overview", {
      error: observationErrors,
      success: FactoryOverview,
    })
      .annotate(
        StaleOn,
        staleOn({ kind: "project" }, { kind: "configuration" }, { kind: "navigation" }),
      )
      .annotate(OpenApi.Summary, "Read the whole overview")
      .annotate(
        OpenApi.Description,
        "Returns each project with every card, run, and label, the loops, the attention entries, and whether the instance is set up.",
      ),
    HttpApiEndpoint.get("projectBoard", "/api/views/projects/:project/board", {
      error: projectErrors,
      params: projectParams,
      success: ProjectBoardView,
    })
      .annotate(StaleOn, projectStaleness)
      .annotate(OpenApi.Summary, "Read a project's board page")
      .annotate(
        OpenApi.Description,
        "Returns the project with its runs and labels, the cards of every lane except the lanes of closed and merged items, which have their counts, and the item keys of every card.",
      ),
    HttpApiEndpoint.get("project", "/api/views/projects/:project", {
      error: projectErrors,
      params: projectParams,
      success: ProjectView,
    })
      .annotate(StaleOn, projectStaleness)
      .annotate(OpenApi.Summary, "Read a whole project")
      .annotate(
        OpenApi.Description,
        "Returns the project with every card, run, and label across its member repositories.",
      ),
    HttpApiEndpoint.get("taskPage", "/api/views/tasks/:owner/:repository/:item", {
      error: taskErrors,
      params: taskParams,
      success: TaskPageView,
    })
      .annotate(StaleOn, staleOnRepositoryItems)
      .annotate(OpenApi.Summary, "Read a task's page")
      .annotate(
        OpenApi.Description,
        "Returns the task that contains the item with its newest 25 runs, the identities of every run, and the comments, commit ranges, trigger lanes, and step outputs of every run.",
      ),
    HttpApiEndpoint.get("taskHistory", "/api/views/tasks/:owner/:repository/:item/history", {
      error: taskErrors,
      params: taskParams,
      success: TaskView,
    })
      .annotate(StaleOn, staleOnRepositoryItems)
      .annotate(OpenApi.Summary, "Read a task's history")
      .annotate(
        OpenApi.Description,
        "Returns the task that contains the item with every run, and the comments, commit ranges, trigger lanes, and step outputs of every run.",
      ),
    HttpApiEndpoint.get(
      "pullRequestFiles",
      "/api/views/projects/:project/pull-requests/:repository/:item/files",
      {
        error: pullRequestFilesErrors,
        params: fileChangesParams,
        query: FileChangesQuery,
        success: FileChanges,
      },
    )
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Read every changed file")
      .annotate(
        OpenApi.Description,
        "Returns every commit-pinned file of a whole pull request or of a comparison from an attempt checkout base to its pushed head, with its whole patch. Reports missing patches and truncated file lists. Requires read access to the repository's project.",
      )
      .annotate(OpenApi.Transform, describeFileChangesQuery),
    HttpApiEndpoint.get("run", "/api/views/runs/:runId", {
      error: observationErrors,
      params: runParams,
      query: transcriptQuery,
      success: RunDetailView,
    })
      .annotate(StaleOn, staleOn({ kind: "run", param: "runId" }, { kind: "configuration" }))
      .annotate(OpenApi.Summary, "Read a run's page")
      .annotate(
        OpenApi.Description,
        "Returns the run with its prompts, event payload, and the latest transcript page. Use after for updates, or before and attempt together for earlier messages.",
      )
      .annotate(OpenApi.Transform, transcriptCursors),
    HttpApiEndpoint.get("configuration", "/api/views/configuration", {
      error: [StoreFailed],
      success: ConfigurationView,
    })
      .annotate(StaleOn, staleOn({ kind: "configuration" }, { kind: "worker" }))
      .annotate(OpenApi.Summary, "Read the configuration editor's view")
      .annotate(
        OpenApi.Description,
        "Returns the configuration as the configuration editor shows it: every entity with its prompts, personas, lanes, and preflight results.",
      ),
    HttpApiEndpoint.get("desk", "/api/views/desk", { error: observationErrors, success: DeskView })
      .annotate(StaleOn, staleOn({ kind: "worker" }, { kind: "activity" }))
      .annotate(OpenApi.Summary, "Read the whole desk")
      .annotate(
        OpenApi.Description,
        "Returns every running attempt, item not moving, and recent run, and the worker slots.",
      ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(OperatorHttpPolicy);
