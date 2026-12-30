import { allowed, Can } from "@usine/core/can";
import { WebPages } from "@usine/core/configuration";
import { ProjectId } from "@usine/core/project";
import { AgentName } from "@usine/core/agent";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Effect, Schema } from "effect";
import { LabelPreflightFinding } from "./needs/label-preflight.ts";
import { RunSummaryView } from "./run/view.ts";
import { BoardItemLink, BoardView, LabelView, PagedBoardView, UncardedRunView } from "./board.ts";
import { NeedView } from "./needs/needs.ts";

/** Item identities used by navigation, notifications, and run headings. */
export class TaskIdentityView extends Schema.Class<
  TaskIdentityView,
  Brand.Brand<"@usine/api/overview/TaskIdentityView">
>("@usine/orchestrator/TaskIdentityView")({
  ...BoardItemLink.fields,
  repository: RepositoryName,
  items: Schema.Array(BoardItemLink).check(Schema.isNonEmpty()),
}) {}

const webPages = WebPages.pipe(Schema.withDecodingDefaultKey(Effect.succeed("all" as const)));

/** The Project's summary status: clear, active, or needs operator attention. */
export const ProjectStatus = Schema.Literals(["clear", "active", "needs-you"]);
/** The project's summary status: clear, active, or needs operator attention. */
export type ProjectStatus = typeof ProjectStatus.Type;

const projectFields = {
  /** The configured project ID; omitted in repository-only projections. */
  id: Schema.optionalKey(ProjectId),
  /** The configured project display name; omitted in repository-only projections. */
  name: Schema.optionalKey(Schema.String),
  /** Member repositories in configured order; defaults to an empty list for older projections. */
  repositories: Schema.Array(RepositoryName).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /** First member repository, retained for repository-scoped clients. */
  repository: RepositoryName,
  /** Whether the project needs attention, has active runs, or is clear. */
  status: ProjectStatus,
  /** Failures from creating this Project's declared labels, which don't block the Board. */
  preflightFindings: Schema.Array(LabelPreflightFinding),
  /**
   * Whether this member may create issues and configuration entities or talk to the supervisor
   * in this project.
   */
  can: Schema.Struct({
    createIssue: Can,
    createEntity: Schema.Struct({ loop: Can, label: Can }),
    converse: Can,
  }).pipe(
    Schema.withConstructorDefault(
      Effect.succeed({
        createIssue: allowed,
        createEntity: { loop: allowed, label: allowed },
        converse: allowed,
      }),
    ),
  ),
};

/**
 * Every open run and the latest 50 closed runs across the instance, newest first within each
 * repository.
 */
const projectRuns = Schema.Array(RunSummaryView);
/** The runs of `runs` whose item has no card, in the same order. */
const uncardedRuns = Schema.Array(UncardedRunView).pipe(
  Schema.withConstructorDefault(Effect.succeed([])),
);
/** The repository's label catalog, used to color badges on cards and lanes. */
const projectLabels = Schema.Array(LabelView);

/** A project with its runs, its board with every card, its label catalog, and preflight findings. */
export class ProjectView extends Schema.Class<
  ProjectView,
  Brand.Brand<"@usine/api/overview/ProjectView">
>("@usine/orchestrator/ProjectView")({
  ...projectFields,
  runs: projectRuns,
  /** The task cards grouped into the project lanes. */
  board: BoardView,
  uncardedRuns,
  labels: projectLabels,
}) {}

/**
 * A project as its board page shows it: the lanes of closed and merged items are counted, and every
 * other lane has its cards.
 */
export class ProjectBoardView extends Schema.Class<
  ProjectBoardView,
  Brand.Brand<"@usine/api/overview/ProjectBoardView">
>("@usine/api/ProjectBoardView")({
  ...projectFields,
  runs: projectRuns,
  /** The task cards grouped into the project lanes. */
  board: PagedBoardView,
  uncardedRuns,
  labels: projectLabels,
}) {}

/** A project with each lane's card count without its cards, and without runs or labels. */
export class ProjectSummaryView extends Schema.Class<
  ProjectSummaryView,
  Brand.Brand<"@usine/api/overview/ProjectSummaryView">
>("@usine/api/ProjectSummaryView")({
  ...projectFields,
  /** The project lanes, each with its `totalItems` and no cards. */
  board: BoardView,
}) {}

/** A project as navigation shows it: its runs, without its board or labels. */
export class NavigationProjectView extends Schema.Class<
  NavigationProjectView,
  Brand.Brand<"@usine/api/overview/NavigationProjectView">
>("@usine/api/NavigationProjectView")({
  ...projectFields,
  runs: projectRuns,
}) {}

/** A Loop's trigger and Agent with its runtime pause state. */
export class LoopView extends Schema.Class<LoopView, Brand.Brand<"@usine/api/overview/LoopView">>(
  "@usine/orchestrator/LoopView",
)({
  /** The project-qualified loop name. */
  name: LoopName,
  /** The trigger stream, such as `github.issue`, `github.pr`, or `schedule`. */
  trigger: Schema.String,
  /** The referenced agent name. */
  agent: AgentName,
  /** Whether the loop is paused for new trigger submissions. */
  paused: Schema.Boolean,
  /** Whether this member may pause or resume the loop now. */
  can: Schema.Struct({ pause: Can, unpause: Can }).pipe(
    Schema.withConstructorDefault(Effect.succeed({ pause: allowed, unpause: allowed })),
  ),
}) {}

/** The Projects, Loops, and operator needs of a configured factory. */
export class ReadyOverview extends Schema.TaggedClass<
  ReadyOverview,
  Brand.Brand<"@usine/api/overview/ReadyOverview">
>("@usine/orchestrator/ReadyOverview")("Ready", {
  /** The configured projects with their boards and run summaries. */
  projects: Schema.Array(ProjectView),
  /** Loaded loops with their current pause state. */
  loops: Schema.Array(LoopView),
  /** Unacknowledged entries that need operator attention. */
  needsYou: Schema.Array(NeedView),
  /** Attention entries acknowledged for their displayed revision. */
  dismissedNeeds: Schema.Array(NeedView).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** The instance's `settings.web_pages`; decoding defaults to `all`. */
  webPages,
}) {}

/** The overview during setup, with the error that prevents normal operation. */
export class NeedsSetupOverview extends Schema.TaggedClass<
  NeedsSetupOverview,
  Brand.Brand<"@usine/api/overview/NeedsSetupOverview">
>("@usine/orchestrator/NeedsSetupOverview")("NeedsSetup", {
  /** The setup failure tag. */
  errorTag: Schema.NonEmptyString,
  /** The projects available from stored configuration while setup is incomplete. */
  projects: Schema.Array(ProjectView),
  /** The loaded loops available while setup is incomplete. */
  loops: Schema.Array(LoopView),
  /** The unacknowledged attention entries available while setup is incomplete. */
  needsYou: Schema.Array(NeedView),
  /** The acknowledged attention entries available while setup is incomplete. */
  dismissedNeeds: Schema.Array(NeedView).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** The stored `settings.web_pages`; decoding defaults to `all`. */
  webPages,
}) {}

/** The operator overview, depending on whether factory setup is complete. */
export const FactoryOverview = Schema.Union([ReadyOverview, NeedsSetupOverview]);
/** The operator overview, depending on whether factory setup is complete. */
export type FactoryOverview = typeof FactoryOverview.Type;

const summaryFields = {
  /** The configured projects, each with its lanes' card counts. */
  projects: Schema.Array(ProjectSummaryView),
  /** Loaded loops with their current pause state. */
  loops: Schema.Array(LoopView),
  /** Unacknowledged entries that need operator attention. */
  needsYou: Schema.Array(NeedView),
  /** Attention entries acknowledged for their displayed revision. */
  dismissedNeeds: Schema.Array(NeedView),
  /** The instance's `settings.web_pages`. */
  webPages: WebPages,
};

/** The summary of a configured factory's overview. */
export class ReadyOverviewSummary extends Schema.TaggedClass<
  ReadyOverviewSummary,
  Brand.Brand<"@usine/api/overview/ReadyOverviewSummary">
>("@usine/api/ReadyOverviewSummary")("Ready", summaryFields) {}

/** The summary of the overview during setup, with the error that prevents normal operation. */
export class NeedsSetupOverviewSummary extends Schema.TaggedClass<
  NeedsSetupOverviewSummary,
  Brand.Brand<"@usine/api/overview/NeedsSetupOverviewSummary">
>("@usine/api/NeedsSetupOverviewSummary")("NeedsSetup", {
  /** The setup failure tag. */
  errorTag: Schema.NonEmptyString,
  ...summaryFields,
}) {}

/**
 * The overview's summary: each project with its lanes' card counts, without cards, runs, or
 * labels; the loops; and the attention entries.
 */
export const OverviewSummaryView = Schema.Union([ReadyOverviewSummary, NeedsSetupOverviewSummary]);
/** The overview's summary, depending on whether factory setup is complete. */
export type OverviewSummaryView = typeof OverviewSummaryView.Type;

const navigationFields = {
  /** The identities of every task card, for screens that omit boards. */
  identities: Schema.Array(TaskIdentityView),
  /** The configured projects with their runs. */
  projects: Schema.Array(NavigationProjectView),
  /** Loaded loops with their current pause state. */
  loops: Schema.Array(LoopView),
  /** The instance's `settings.web_pages`. */
  webPages: WebPages,
};

/** What a configured factory's navigation shows. */
export class ReadyNavigationView extends Schema.TaggedClass<
  ReadyNavigationView,
  Brand.Brand<"@usine/api/overview/ReadyNavigationView">
>("@usine/api/ReadyNavigationView")("Ready", navigationFields) {}

/** What navigation shows during setup, with the error that prevents normal operation. */
export class NeedsSetupNavigationView extends Schema.TaggedClass<
  NeedsSetupNavigationView,
  Brand.Brand<"@usine/api/overview/NeedsSetupNavigationView">
>("@usine/api/NeedsSetupNavigationView")("NeedsSetup", {
  /** The setup failure tag. */
  errorTag: Schema.NonEmptyString,
  ...navigationFields,
}) {}

/**
 * What navigation shows: the projects with their runs, the identities of their task cards, and the
 * loops, without boards or attention entries.
 */
export const NavigationView = Schema.Union([ReadyNavigationView, NeedsSetupNavigationView]);
/** What navigation shows, depending on whether factory setup is complete. */
export type NavigationView = typeof NavigationView.Type;

/** The entries that need operator attention, and those acknowledged. */
export class AttentionView extends Schema.Class<
  AttentionView,
  Brand.Brand<"@usine/api/overview/AttentionView">
>("@usine/api/AttentionView")({
  /** Unacknowledged entries that need operator attention. */
  needsYou: Schema.Array(NeedView),
  /** Attention entries acknowledged for their displayed revision. */
  dismissedNeeds: Schema.Array(NeedView),
}) {}
