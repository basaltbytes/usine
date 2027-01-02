import { Source } from "@usine/core/expression";
import { WebPages, ConfigFileError, InstancePath } from "@usine/core/configuration";
import { LaneItemState, LaneName, Project } from "@usine/core/project";
import { CheckRunName } from "@usine/core/check-run";
import { AccessScope, RoleBinding } from "@usine/core/access";
import { AgentPersona, AgentName, SupervisorPlacementKind } from "@usine/core/agent";
import { Harness } from "@usine/core/agent/brain";
import { RepositoryTrustMode } from "@usine/core/attempt/trust";
import { GatewaySlot } from "@usine/core/agent/provider";
import { CycleLimit } from "@usine/core/cycle-budget";
import {
  LoopLabelChange,
  LoopName,
  LoopOutcome,
  ItemMode,
  LoopPermissions,
  OutcomeName,
  LoopApproval,
  LoopPriority,
  PromptTemplate,
} from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName, RegistryTag } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import {
  ContainerCpus,
  ContainerImage,
  ImageDigest,
  ContainerLimits,
  ContainerMemoryMib,
  ContainerScratchMib,
  ContainerPids,
  GatewayAdminPort,
  GatewayDomain,
  SshDestination,
  SshIdentityFile,
  SshPort,
  TargetWorkers,
  WorkerKind,
  WorkerName,
  WorkerRoot,
  WorkerCapability,
} from "@usine/core/worker";
import { GitHubLabelName } from "@usine/core/label";
import { type Brand, Effect, Schema } from "effect";
import { AgentModelWarnings } from "./model-warnings.ts";
import { Can } from "@usine/core/can";
import { LabelPreflightFinding } from "../needs/label-preflight.ts";
import { MachineView, ProvisionerView, ProvisioningPauseView } from "../workers.ts";
import { StreamName, streamViewFields } from "@usine/core/plugin";
import { brainFields } from "../brain.ts";

/** A Loop's selector as written: the repositories and registry tags. */
export class LoopSelectorView extends Schema.Class<
  LoopSelectorView,
  Brand.Brand<"@usine/api/configuration/LoopSelectorView">
>("@usine/orchestrator/LoopSelectorView")({
  /** Explicit repository names in the selector, or null when omitted. */
  repos: RepositoryName.pipe(Schema.Array, Schema.NullOr),
  /** Registry tags in the selector, or null when omitted. */
  tags: RegistryTag.pipe(Schema.Array, Schema.NullOr),
}) {}

/** The label changes that usine applies to a run's item for its loop; null where none is declared. */
/** One named outcome of a Loop and the labels that usine changes when a run ends with it. */
export class LoopOutcomeView extends Schema.Class<
  LoopOutcomeView,
  Brand.Brand<"@usine/api/configuration/LoopOutcomeView">
>("@usine/orchestrator/LoopOutcomeView")({
  name: OutcomeName,
  /** The prose that tells the agent when its work ends with this outcome. */
  when: LoopOutcome.fields.when,
  add: Schema.Array(GitHubLabelName),
  remove: Schema.Array(GitHubLabelName),
}) {}

export class LoopLabelsView extends Schema.Class<
  LoopLabelsView,
  Brand.Brand<"@usine/api/configuration/LoopLabelsView">
>("@usine/orchestrator/LoopLabelsView")({
  /** Applied when an attempt starts, before the agent runs. */
  onStart: Schema.NullOr(LoopLabelChange),
  /** Applied when an attempt ends with a question. */
  onQuestion: Schema.NullOr(LoopLabelChange),
  /** Applied when an attempt ends with a blocker. */
  onBlocked: Schema.NullOr(LoopLabelChange),
  /** The run's named outcomes in declaration order; empty when the loop declares none. */
  outcomes: Schema.Array(LoopOutcomeView),
}) {}

/** A parsed Loop file with its runtime pause state. */
export class LoopFileView extends Schema.Class<
  LoopFileView,
  Brand.Brand<"@usine/api/configuration/LoopFileView">
>("@usine/orchestrator/LoopFileView")({
  /** The project-qualified loop name. */
  name: LoopName,
  /** The loop file path relative to the instance folder. */
  file: InstancePath,
  /** The trigger's `on:` stream. */
  stream: StreamName,
  /** The trigger's `if:` expression as written, or null for a trigger that only declares labels. */
  condition: Schema.NullOr(Source),
  /** Labels of which an item must have at least one; empty when the trigger declares none. */
  label: Schema.Array(GitHubLabelName),
  /** Labels of which an item must have none. */
  without: Schema.Array(GitHubLabelName),
  /** The trigger's settings as its stream encodes them, such as a schedule's `cron` and `tz`. */
  settings: Schema.JsonObject,
  /** The trigger's `backfill`, or null when the loop takes its stream's default. */
  backfill: Schema.NullOr(Schema.Boolean),
  /** Null when omitted; the loop then applies to every repository in its project. */
  selector: Schema.NullOr(LoopSelectorView),
  /** Project repositories that match the selector, in registry order. */
  repositories: Schema.Array(RepositoryName),
  /** Whether a matched event must wait for operator approval. */
  approval: LoopApproval,
  /** The maximum cycles on one item before an operator reset. */
  maxCycles: CycleLimit,
  /** The branch access of an item loop. */
  item: Schema.optionalKey(ItemMode),
  /** The GitHub permission level for attempt credentials. */
  permissions: LoopPermissions,
  /** The loop's literal priority or expression, or null for the default zero. */
  priority: Schema.NullOr(LoopPriority),
  /** The check run that usine posts for each run of a pull request loop, or null for none. */
  check: Schema.NullOr(CheckRunName),
  /** The step name recorded in runs of this loop. */
  step: StepName,
  /** The referenced agent name. */
  agent: AgentName,
  /**
   * The workers that the loop's own `workers` list names, or null when it has none or the reader
   * isn't an instance admin. The agent's list also restricts the loop's runs.
   */
  workers: Schema.NullOr(TargetWorkers).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** The Markdown prompt template, with its `{{ }}` expressions as written. */
  prompt: PromptTemplate,
  /** Whether runtime loop control prevents new trigger submissions. */
  paused: Schema.Boolean,
  /** Labels the trigger compares against that the loop's project doesn't declare. */
  undeclaredLabels: Schema.Array(GitHubLabelName),
  /** The label changes that usine applies to the run's item, or null when the agent changes them. */
  labels: Schema.NullOr(LoopLabelsView),
  /** Labels that the loop's `labels` changes and the loop's project doesn't declare. */
  undeclaredLabelChanges: Schema.Array(GitHubLabelName),
  /** Whether this member may pause or resume the loop now. */
  can: Schema.Struct({ pause: Can, unpause: Can }),
}) {}

/**
 * A stream that loops can listen to, as a client shows and edits a loop on it: its descriptor's
 * manifest JSON without the settings schema. `environment` is the CEL environment of a loop's
 * expressions on the stream: the descriptor's, with the core's `repo` variable.
 */
export class StreamView extends Schema.Class<
  StreamView,
  Brand.Brand<"@usine/api/configuration/StreamView">
>("@usine/orchestrator/StreamView")(streamViewFields) {}

/** A Loop file that failed to load and opens no Runs, with the failed stage and reason. */
export class QuarantinedLoopView extends Schema.Class<
  QuarantinedLoopView,
  Brand.Brand<"@usine/api/configuration/QuarantinedLoopView">
>("@usine/orchestrator/QuarantinedLoopView")({
  /**
   * The identifier of a quarantined stored loop (`project/loop` in version 2), or the file name
   * without its folder and `.md` extension.
   */
  name: Schema.NonEmptyString,
  /** The invalid file path relative to the instance folder. */
  file: InstancePath,
  /** The failed loading stage and validation diagnostic. */
  error: ConfigFileError,
}) {}

/** A parsed rostered Agent file with the Loops that use it. */
export class AgentFileView extends Schema.Class<
  AgentFileView,
  Brand.Brand<"@usine/api/configuration/AgentFileView">
>("@usine/orchestrator/AgentFileView")({
  /** The roster name referenced by loops. */
  name: AgentName,
  /** The agent file path relative to the instance folder. */
  file: InstancePath,
  ...brainFields,
  /** The standing instructions supplied to the agent. */
  persona: AgentPersona,
  /** The loaded Loops that use this Agent. */
  loops: Schema.Array(LoopName),
  /**
   * The workers that the agent's own `workers` list names, or null when it has none or the reader
   * isn't an instance admin. A loop's list also restricts the runs that it opens with the agent.
   */
  workers: Schema.NullOr(TargetWorkers).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  modelWarnings: AgentModelWarnings,
}) {}

/**
 * An Agent file that failed to load and is left out of the roster, with the failed stage and
 * reason.
 */
export class InvalidAgentView extends Schema.Class<
  InvalidAgentView,
  Brand.Brand<"@usine/api/configuration/InvalidAgentView">
>("@usine/orchestrator/InvalidAgentView")({
  /** The file name without its folder and `.md` extension. */
  name: Schema.NonEmptyString,
  /** The invalid file path relative to the instance folder. */
  file: InstancePath,
  /** The failed loading stage and validation diagnostic. */
  error: ConfigFileError,
}) {}

/**
 * The Gateway in front of an SSH Worker. Includes only the name of the environment variable with
 * its admin token.
 */
export class GatewayView extends Schema.Class<
  GatewayView,
  Brand.Brand<"@usine/api/configuration/GatewayView">
>("@usine/orchestrator/GatewayView")({
  /** The gateway domain used for credential-injected requests. */
  domain: GatewayDomain,
  /** The SSH destination used to reach the gateway. */
  destination: SshDestination,
  /** The gateway administration HTTP port. */
  adminPort: GatewayAdminPort,
  /** The environment-variable name for the gateway admin token, never its value. */
  adminTokenEnv: Schema.NonEmptyString,
  /** The model providers whose credentials the gateway injects. */
  llmProviders: Schema.Array(GatewaySlot),
}) {}

/** The current slot usage of a Worker. */
export class WorkerSlotsView extends Schema.Class<
  WorkerSlotsView,
  Brand.Brand<"@usine/api/configuration/WorkerSlotsView">
>("@usine/orchestrator/WorkerSlotsView")({
  /** The number of slots for Attempts: `max_concurrent_attempts` once a reload applied it. */
  capacity: Schema.Int,
  /** The number of occupied attempt slots; it can exceed capacity after a reduction. */
  leased: Schema.Int,
}) {}

/** A passed preflight check, at an ISO instant. */
export class PassedCheckView extends Schema.TaggedClass<
  PassedCheckView,
  Brand.Brand<"@usine/api/configuration/PassedCheckView">
>("@usine/orchestrator/PassedCheckView")("Passed", {
  /** The check completion time as an ISO 8601 timestamp. */
  checkedAt: Schema.String,
}) {}

/**
 * A passed check of the Worker's own prerequisites, at an ISO instant, that found it running
 * Attempts without a capability that keeps them apart, such as an SSH Worker without Docker.
 */
export class DegradedCheckView extends Schema.TaggedClass<
  DegradedCheckView,
  Brand.Brand<"@usine/api/configuration/DegradedCheckView">
>("@usine/orchestrator/DegradedCheckView")("Degraded", {
  /** The check completion time as an ISO 8601 timestamp. */
  checkedAt: Schema.String,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/**
 * A check that the preflight left for later, at an ISO instant, such as a provisioned Worker's
 * harness checks, which run on its first machine each day.
 */
export class DeferredCheckView extends Schema.TaggedClass<
  DeferredCheckView,
  Brand.Brand<"@usine/api/configuration/DeferredCheckView">
>("@usine/orchestrator/DeferredCheckView")("Deferred", {
  /** The check completion time as an ISO 8601 timestamp. */
  checkedAt: Schema.String,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/** A preflight check that found a missing prerequisite or couldn't run, at an ISO instant. */
export class FailedCheckView extends Schema.TaggedClass<
  FailedCheckView,
  Brand.Brand<"@usine/api/configuration/FailedCheckView">
>("@usine/orchestrator/FailedCheckView")("Failed", {
  /** The check completion time as an ISO 8601 timestamp. */
  checkedAt: Schema.String,
  /** Null when the check itself failed, such as a timed-out probe. */
  capability: Schema.NullOr(WorkerCapability),
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/** The last worker preflight result, including checks deferred until a machine exists. */
export const PreflightCheckView = Schema.Union([
  PassedCheckView,
  DegradedCheckView,
  DeferredCheckView,
  FailedCheckView,
]);
/** The last worker preflight result, including checks deferred until a machine exists. */
export type PreflightCheckView = typeof PreflightCheckView.Type;

/** The last preflight of one harness on a Worker. */
export class HarnessPreflightView extends Schema.Class<
  HarnessPreflightView,
  Brand.Brand<"@usine/api/configuration/HarnessPreflightView">
>("@usine/orchestrator/HarnessPreflightView")({
  /** The coding-agent CLI checked by preflight. */
  harness: Harness,
  /** The latest preflight outcome for this harness. */
  check: PreflightCheckView,
}) {}

/**
 * The container of each Attempt on an SSH Worker with Docker, from `usine.yaml`. Each limit is
 * null if `usine.yaml` leaves it unset, so preflight derives it from the machine.
 */
export class ContainerView extends Schema.Class<
  ContainerView,
  Brand.Brand<"@usine/api/configuration/ContainerView">
>("@usine/orchestrator/ContainerView")({
  /** Null for the default image of this usine release. */
  image: Schema.NullOr(ContainerImage),
  /** The CPU limit per attempt container, or null for the derived default. */
  cpus: Schema.NullOr(ContainerCpus),
  /** The memory limit per attempt container in MiB, or null for the derived default. */
  memoryMib: Schema.NullOr(ContainerMemoryMib),
  /** The process limit per attempt container, or null for the derived default. */
  pids: Schema.NullOr(ContainerPids),
  /** The `/dev/shm` capacity in MiB, or null for `tmpfsSizeMib`. */
  shmSizeMib: Schema.NullOr(ContainerScratchMib),
  /** The `/dev/shm` capacity in MiB if `shmSizeMib` is null, or null for the default. */
  tmpfsSizeMib: Schema.NullOr(ContainerScratchMib),
}) {}

/** What a member may do with a Worker now. */
export const WorkerCan = Schema.Struct({
  /**
   * Refused while a preflight runs, while an Attempt runs on the Worker, and while the scheduler
   * runs no Attempts, as in setup mode.
   */
  runPreflight: Can,
});
export type WorkerCan = typeof WorkerCan.Type;

/** A Worker as declared in `usine.yaml`, with its slot usage and last preflight. */
export class WorkerConfigurationView extends Schema.Class<
  WorkerConfigurationView,
  Brand.Brand<"@usine/api/configuration/WorkerConfigurationView">
>("@usine/orchestrator/WorkerConfigurationView")({
  /** The configured worker identity. */
  name: WorkerName,
  /** The executor kind used to run attempts. */
  kind: WorkerKind,
  /** The configured maximum simultaneous attempts on this worker. */
  maxConcurrentAttempts: Schema.Int,
  /** Whether `usine.yaml` pauses the worker, so it takes no new attempts. */
  paused: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
    Schema.withConstructorDefault(Effect.succeed(false)),
  ),
  /** An SSH Worker's connection and root, or null for the other kinds. */
  destination: Schema.NullOr(SshDestination),
  /** The SSH port, or null to use the client default or for a non-SSH worker. */
  port: Schema.NullOr(SshPort),
  /** The SSH private-key path, or null to use normal SSH identity selection. */
  identityFile: Schema.NullOr(SshIdentityFile),
  /** The remote checkout root, or null for a non-SSH worker. */
  root: Schema.NullOr(WorkerRoot),
  /** The credential-injecting gateway settings, or null without a gateway. */
  gateway: Schema.NullOr(GatewayView),
  /** An SSH Worker's Attempt container, used if its machine has Docker; null for the other kinds. */
  container: Schema.NullOr(ContainerView),
  /**
   * The digest of the image that new Attempt containers start from, from the last preflight or the
   * last pull before an Attempt. Null before either, for a machine without the image or a container
   * runtime, and for the other kinds.
   */
  imageDigest: Schema.NullOr(ImageDigest).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /**
   * The limits of each Attempt container from the last passed preflight that checked the
   * Worker's machine: the ones `usine.yaml` sets and the ones derived from the machine. Null
   * before one, for a machine without Docker, and for the other kinds.
   */
  containerLimits: Schema.NullOr(ContainerLimits).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** A provisioned SSH Worker's provisioner, which creates one machine per Attempt, or null. */
  provisioner: Schema.NullOr(ProvisionerView).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** A provisioned Worker's machines in flight, oldest first. */
  machines: Schema.Array(MachineView).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** A provisioned Worker's last failed machine creation, or null after a success. */
  provisioning: Schema.NullOr(ProvisioningPauseView).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** Null while the scheduler runs no Attempts, as in setup mode. */
  slots: Schema.NullOr(WorkerSlotsView),
  /**
   * The Worker's own prerequisites: machine, Git, memory, Gateway, credentials, and Docker. Null
   * before any preflight. Degraded for an SSH Worker without Docker.
   */
  prerequisites: Schema.NullOr(PreflightCheckView),
  /** Whether a preflight is queued or running for this worker. */
  preflightRunning: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
  /** In harness name order; empty before any harness check. */
  harnesses: Schema.Array(HarnessPreflightView),
  /**
   * What the last passed preflight of the Worker's machine found missing that Attempts run
   * without, such as a kernel log that the SSH user can't read; empty before one.
   */
  findings: Schema.Array(Schema.String).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** Whether this member may run preflight on the Worker now. */
  can: WorkerCan,
}) {}

/** A Worker removed by a reload that still runs Attempts. It's removed when the last one ends. */
export class RemovedWorkerView extends Schema.Class<
  RemovedWorkerView,
  Brand.Brand<"@usine/api/configuration/RemovedWorkerView">
>("@usine/orchestrator/RemovedWorkerView")({
  /** The removed worker identity retained until its attempts end. */
  name: WorkerName,
  /** The number of attempts still running on this removed worker. */
  running: Schema.Int,
}) {}

/** A GitHub label in one repository, as of the last label poll. */
export class LabelStateView extends Schema.Class<
  LabelStateView,
  Brand.Brand<"@usine/api/configuration/LabelStateView">
>("@usine/orchestrator/LabelStateView")({
  /** The GitHub label name. */
  name: GitHubLabelName,
  /** Null until polling has read the repository's labels. */
  onGitHub: Schema.NullOr(Schema.Boolean),
  /** The repository's label color, else the color that its project declares, as six hex digits. */
  color: Schema.NullOr(Schema.String),
  /** The GitHub or declared label description, or null without one. */
  description: Schema.NullOr(Schema.String),
  /** Whether the repository's project declares the label, so usine creates it if missing. */
  declared: Schema.Boolean,
  /** The reason usine couldn't create or confirm the label at the last poll. */
  failure: Schema.NullOr(LabelPreflightFinding),
}) {}

/** A lane source that routes Items by label. */
export class LabelLaneSourceView extends Schema.TaggedClass<
  LabelLaneSourceView,
  Brand.Brand<"@usine/api/configuration/LabelLaneSourceView">
>("@usine/orchestrator/LabelLaneSourceView")("Label", {
  /** The label and its repository creation status for this lane source. */
  label: LabelStateView,
}) {}

/** A lane source that routes Items by issue or pull request state. */
export class StateLaneSourceView extends Schema.TaggedClass<
  StateLaneSourceView,
  Brand.Brand<"@usine/api/configuration/StateLaneSourceView">
>("@usine/orchestrator/StateLaneSourceView")("State", {
  /** The issue or pull request state that selects this lane. */
  state: LaneItemState,
}) {}

/** A GitHub label or item state used to place tasks in a board lane. */
export const LaneSourceView = Schema.Union([LabelLaneSourceView, StateLaneSourceView]);
/** A GitHub label or item state used to place tasks in a board lane. */
export type LaneSourceView = typeof LaneSourceView.Type;

/** One lane declared in a project, with its sources in file order. */
export class LaneConfigurationView extends Schema.Class<
  LaneConfigurationView,
  Brand.Brand<"@usine/api/configuration/LaneConfigurationView">
>("@usine/orchestrator/LaneConfigurationView")({
  /** The configured lane display name. */
  name: LaneName,
  /** The label and state sources in configured order. */
  sources: Schema.Array(LaneSourceView),
}) {}

/** A registered repository with its lanes in Board order, declared labels, and Loops. */
export class RepositoryConfigurationView extends Schema.Class<
  RepositoryConfigurationView,
  Brand.Brand<"@usine/api/configuration/RepositoryConfigurationView">
>("@usine/orchestrator/RepositoryConfigurationView")({
  /** The registered repository in `owner/name` form. */
  name: RepositoryName,
  /** Registry tags used by loop selectors. */
  tags: Schema.Array(RegistryTag),
  /** Empty if `usine.yaml` declares no lanes, so the Board proposes lanes from the labels. */
  lanes: Schema.Array(LaneConfigurationView),
  /** The labels that the repository's project declares, as this repository has them. */
  declaredLabels: Schema.Array(LabelStateView),
  /** The project loops whose selectors select this repository. */
  loops: Schema.Array(LoopName),
}) {}

/** The `settings`, `operator`, and `tracing` of `usine.yaml`, with defaults applied. */
export class SettingsView extends Schema.Class<
  SettingsView,
  Brand.Brand<"@usine/api/configuration/SettingsView">
>("@usine/orchestrator/SettingsView")({
  /** The interval between two reconciliations of CI, in seconds. */
  ciPollInterval: Schema.Int,
  /** The maximum child sessions per attempt. */
  maxChildren: Schema.Int,
  /** The attempt wall-clock ceiling in minutes, or null without a ceiling. */
  maxAttemptMinutes: Schema.NullOr(Schema.Int),
  /** The attempt token ceiling, or null without a ceiling. */
  maxAttemptTokens: Schema.NullOr(Schema.Int),
  /**
   * The minutes an idle child that answered waits for its background work, or null without a
   * limit.
   */
  maxBackgroundWaitMinutes: Schema.NullOr(Schema.Int),
  /**
   * The minutes that usine tries to reattach an attempt after a restart, or null without a limit.
   */
  maxReattachMinutes: Schema.NullOr(Schema.Int).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** Whether children may keep working on usage credits after the plan's usage limit. */
  allowUsageCredits: Schema.Boolean,
  /** Which attempts load the repository's own instruction files, skills, settings, and hooks. */
  repositoryTrust: RepositoryTrustMode,
  /**
   * The days after an Item closes or merges before usine deletes the content of its step outputs,
   * or null to keep all content.
   */
  outputRetentionDays: Schema.NullOr(Schema.Int),
  /** The pages the web UI shows: `all`, or `essential`. */
  webPages: WebPages,
  /**
   * Where supervisor turns run: `host`, on the orchestrator host as local attempts run, with the
   * harness's login and, for an instance admin's turns, its tools; or `container`, in the
   * read-only supervisor sandbox. The instance's workers decide it: an instance with a local worker
   * runs the supervisor on its host.
   */
  supervisorPlacement: SupervisorPlacementKind,
  /**
   * The harness, model, and options of the supervisor role, or null when the role is not
   * configured. `ownTools` says why the harness keeps all its own tools, which the supervisor's
   * placement limits to reading for the turns that keep only read tools, or is null when the
   * harness keeps only its read and search tools.
   * `unavailable` says why supervisor sessions can't run on this orchestrator, or is null when
   * they can.
   */
  supervisor: Schema.NullOr(
    Schema.Struct({
      ...brainFields,
      ownTools: Schema.NullOr(Schema.NonEmptyString),
      unavailable: Schema.NullOr(Schema.NonEmptyString),
    }),
  ),
  /** The configured operator login, or null when unset. */
  operator: Schema.NullOr(OperatorLogin),
  /** The last hint received in this process, or null before any hint. */
  lastHintAt: Schema.NullOr(Schema.String),
  /** The span export settings, or null if `usine.yaml` has no `tracing` block. */
  tracing: Schema.NullOr(Schema.Struct({ otlpUrl: Schema.String, serviceName: Schema.String })),
}) {}

/**
 * The parsed instance folder (Loops, Agents, Workers, repositories, and settings), the files that
 * failed to load, and the runtime state of each.
 */
export class ConfigurationView extends Schema.Class<
  ConfigurationView,
  Brand.Brand<"@usine/api/configuration/ConfigurationView">
>("@usine/orchestrator/ConfigurationView")({
  /** The configured projects; defaults to an empty list for older projections. */
  projects: Schema.Array(Project).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  rules: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      scope: AccessScope,
      stream: StreamName,
      paused: Schema.Boolean,
      active: Schema.Boolean,
      /** The validation failure of a stored rule that isn't loaded and starts no turn. */
      quarantine: Schema.optionalKey(ConfigFileError),
    }),
  ).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  supervisorEventTurnsToday: Schema.Int.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(0)),
    Schema.withConstructorDefault(Effect.succeed(0)),
  ),
  bindings: Schema.Array(RoleBinding).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /** The valid loaded loops with runtime pause state. */
  loops: Schema.Array(LoopFileView),
  /** The loop files excluded because loading failed. */
  quarantinedLoops: Schema.Array(QuarantinedLoopView),
  /** The valid loaded agent roster. */
  agents: Schema.Array(AgentFileView),
  /** The agent files excluded because loading failed. */
  invalidAgents: Schema.Array(InvalidAgentView),
  /** Configured workers with current slots and preflight results. */
  workers: Schema.Array(WorkerConfigurationView),
  /** Workers removed from configuration that still have running attempts. */
  removedWorkers: Schema.Array(RemovedWorkerView),
  /** The repository registry with lanes, labels, and matching loops. */
  repositories: Schema.Array(RepositoryConfigurationView),
  /** Instance settings with defaults applied and secrets omitted. */
  settings: SettingsView,
}) {}

/** The stored checks returned by an on-demand worker preflight. */
export class WorkerPreflightView extends Schema.Class<
  WorkerPreflightView,
  Brand.Brand<"@usine/api/configuration/WorkerPreflightView">
>("@usine/orchestrator/WorkerPreflightView")({
  worker: WorkerName,
  prerequisites: Schema.NullOr(PreflightCheckView),
  harnesses: Schema.Array(HarnessPreflightView),
  containerLimits: Schema.NullOr(ContainerLimits),
  /** What the preflight found missing that Attempts run without, as in the Worker's view. */
  findings: Schema.Array(Schema.String),
}) {}
