import { allowed, Can } from "@usine/core/can";
import { WebPages } from "@usine/core/configuration";
import { ProjectId } from "@usine/core/project";
import { AgentName } from "@usine/core/agent";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Effect, Schema } from "effect";
import { LabelPreflightFinding } from "./needs/label-preflight.ts";
import { RunSummaryView } from "./run/view.ts";
import { BoardItemLink, BoardView, LabelView } from "./board.ts";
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

const identities = Schema.Array(TaskIdentityView).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

const webPages = WebPages.pipe(Schema.withDecodingDefaultKey(Effect.succeed("all" as const)));

/** The Project's summary status: clear, active, or needs operator attention. */
export const ProjectStatus = Schema.Literals(["clear", "active", "needs-you"]);
/** The project's summary status: clear, active, or needs operator attention. */
export type ProjectStatus = typeof ProjectStatus.Type;

/**
 * A project with its runs, board, label catalog, and preflight findings. A summary leaves out
 * `runs` and `labels`, and gives each lane its card count without its cards.
 */
export class ProjectView extends Schema.Class<
  ProjectView,
  Brand.Brand<"@usine/api/overview/ProjectView">
>("@usine/orchestrator/ProjectView")({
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
  /**
   * Every open run and the latest 50 closed runs across the instance, newest first within each
   * repository. Absent from a summary.
   */
  runs: RunSummaryView.pipe(Schema.Array, Schema.optionalKey),
  /** The task cards grouped into the project lanes. */
  board: BoardView,
  /** The repository's label catalog, used to color badges on cards and lanes. Absent from a summary. */
  labels: LabelView.pipe(Schema.Array, Schema.optionalKey),
  /** Failures from creating this Project's declared labels, which don't block the Board. */
  preflightFindings: Schema.Array(LabelPreflightFinding),
  /**
   * Whether this member may create each kind of configuration entity that belongs to the project,
   * and talk to the supervisor in the project's scope, now.
   */
  can: Schema.Struct({
    createEntity: Schema.Struct({ loop: Can, label: Can }),
    converse: Can,
  }).pipe(
    Schema.withConstructorDefault(
      Effect.succeed({ createEntity: { loop: allowed, label: allowed }, converse: allowed }),
    ),
  ),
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
  /** Compact task identities for screens that omit boards. */
  identities,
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
  /** Compact task identities for screens that omit boards. */
  identities,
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
