import {
  type AccessScope,
  InstanceScope,
  ProjectScope,
  type Permission,
  type PermissionGrant,
  permits,
} from "@usine/core/access";
import { type Can, allowed, refused } from "@usine/core/can";
import { Notice, OperationAction } from "@usine/core/display";
import type { Message } from "@usine/core/message";
import { coreMessage } from "@usine/api/messages";
import type { RepositoryName } from "@usine/core/repository";
import * as RunState from "@usine/core/run/state";
import { RunBriefView, type RunCan, RunDetailView, RunSummaryView, RunView } from "@usine/api/run";
import { PullRequestMergeCheckView, TaskSummaryView, TaskView } from "@usine/api/task";
import {
  BoardTaskView,
  BoardView,
  ReadOnlyBoardLaneView,
  WritableBoardLaneView,
} from "@usine/api/board";
import {
  AwaitingApprovalView,
  ClosedRunView,
  ClosedUnchangedView,
  ConfigurationHeldView,
  CycleBudgetUsedUpView,
  DeskView,
  LoopPausedView,
  QueuedForWorkerView,
  RunFailedView,
  RunningAttemptView,
  StalledItemView,
  type StallReasonView,
  SuppressedForOperatorView,
  WaitingForStopView,
  WaitingForUpgradeView,
} from "@usine/api/desk";
import {
  ApprovalNeed,
  BackgroundWaitNeed,
  BoardProjectionNeed,
  CheckRunsWithheldNeed,
  ConfigFileNeed,
  CycleBudgetNeed,
  GitHubAccessCheckFailedNeed,
  GitHubAccessNeed,
  GitHubTokenNeed,
  type KnownNeedView,
  type NeedView,
  PoolLimitNeed,
  ProviderCapacityNeed,
  RunFailureNeed,
  EffectExpansionFailureNeed,
  EffectFailureNeed,
  SourceFailureNeed,
  UnconfiguredWorkerNeed,
  UnconfirmedStopNeed,
  UnresponsiveWorkerNeed,
  UpgradeDrainNeed,
  WorkerGatewayNeed,
  WorkerPausedNeed,
  WorkerPreflightNeed,
  WorkerQuotaNeed,
} from "@usine/api/needs";
import {
  type FactoryOverview,
  LoopView,
  NeedsSetupOverview,
  ProjectView,
  ReadyOverview,
} from "@usine/api/overview";
import type { ConfigurationEntityKey, ConfigurationEntityKind } from "@usine/core/configuration";
import {
  ConfigurationEntityView,
  ConfigurationRevisionDetailView,
  ConfigurationView,
  LoopFileView,
  PluginsView,
  PluginView,
  type WorkerCan,
  WorkerConfigurationView,
} from "@usine/api/configuration";
import type { WorkerName } from "@usine/core/worker";
import type { ProjectId } from "@usine/core/project";
import { conversationPermissions, operationsPermissions } from "@usine/api/permissions";
import { stallAction, withNeedActions } from "./core-operations/actions.ts";
import type { LoadedInstance } from "@usine/config/instance";
import type { OperationName } from "@usine/core/plugin";
import type { LoadedPluginOperation } from "../plugins/operations/operations.ts";
import { Match, Option, Record } from "effect";
import {
  type EntityWrite,
  entityWriteOf,
  entityWriteRequirement,
  loopScope,
  projectEntityRequirement,
  repositoryScope,
} from "./access.ts";
import { type WriteOperation, writeDeclarations } from "./operations/declarations.ts";

/**
 * The reason `operation` is refused to a member who lacks `permission` on `scope`, with the data
 * of the `access.denied` error that the operator API answers.
 */
export const accessDenied = (
  permission: Permission,
  scope: AccessScope,
  operation: string,
): Message =>
  coreMessage("access.denied", {
    reason: "permission",
    permission,
    operation,
    scope: scope._tag === "Project" ? "project" : "instance",
    project: scope._tag === "Project" ? scope.project : "",
  });

/**
 * The reason `operation` is refused to a token whose operation ceiling leaves it out; `permission`
 * is the permission that the operation needs.
 */
export const operationNotGranted = (operation: string, permission: Permission): Message =>
  coreMessage("access.denied", {
    reason: "token_ceiling",
    permission,
    operation,
    scope: "any",
    project: "",
  });

/**
 * The member who reads a response: their grants, which operations their credential may call
 * (`admits` takes an ID such as `operator.approve`), and the instance whose projects give each
 * repository its scope.
 */
export interface Viewer extends Caller {
  readonly grants: ReadonlyArray<PermissionGrant>;
  readonly instance: LoadedInstance;
  /** The operations that the loaded plugins declare, by name. */
  readonly pluginOperations: ReadonlyMap<OperationName, LoadedPluginOperation>;
}

/** What the server knows of a request's credential beyond its grants. */
export interface Caller {
  /** Whether the credential may call an operation, by ID such as `operator.approve`. */
  readonly admits: (operation: string) => boolean;
  /**
   * Whether the credential may call a plugin's operation through the operations route: a device
   * token only when it lists the operation, with or without an operation ceiling, and a session
   * always.
   */
  readonly lists: (operation: OperationName) => boolean;
  /** Whether a member signed in with the credential, which talking to the supervisor needs. */
  readonly member: boolean;
}

/**
 * Returns the entry of `operation` for `viewer`: refused when they lack `permission` on `scope`
 * or their credential can't call the operation, and otherwise `state`, the entry that the
 * object's state gives. A refused permission comes before a refused state.
 */
export const entryFor = (
  viewer: Pick<Viewer, "grants" | "admits">,
  operation: string,
  permission: Permission,
  scope: AccessScope,
  state: Can,
): Can => {
  if (!permits(viewer.grants, permission, scope))
    return refused(accessDenied(permission, scope, operation));
  if (!viewer.admits(operation)) return refused(operationNotGranted(operation, permission));
  return state;
};

/**
 * Returns whether `who` may call `operation`, an operation on the instance, now: refused unless
 * they hold its declared permission on the instance.
 */
export const instanceEntry = (
  who: Pick<Viewer, "grants" | "admits">,
  operation: WriteOperation,
): Can =>
  entryFor(
    who,
    `operator.${operation}`,
    writeDeclarations[operation].permission,
    InstanceScope.make(),
    allowed,
  );

const callOperation = "operations.callOperation";

/**
 * Returns whether `viewer` may call the operations route, through which the button of a core's
 * operation calls it: refused for a credential without a member, and for a token whose operation
 * ceiling leaves the route out.
 */
const operationsRouteEntry = (viewer: Pick<Viewer, "admits" | "member">): Can =>
  !viewer.member
    ? refused(coreMessage("auth.member_required", { action: "call_operation" }))
    : viewer.admits(callOperation)
      ? allowed
      : refused(operationNotGranted(callOperation, operationsPermissions.callOperation));

/**
 * Returns whether `who` may create a configuration entity of `kind` now: a loop or a label needs
 * maintain on its project, or on the instance without one; a project needs
 * `projectEntityRequirement`, as the editor checks when it saves; every other kind needs admin.
 */
export const createEntityEntry = (
  who: Pick<Viewer, "grants" | "admits">,
  kind: ConfigurationEntityKind,
  project: Option.Option<ProjectId>,
): Can => {
  const operation = "operator.replaceConfigurationEntity";
  if (kind === "project")
    return entryFor(
      who,
      operation,
      projectEntityRequirement.permission,
      projectEntityRequirement.scope,
      allowed,
    );
  if (kind !== "loop" && kind !== "label")
    return entryFor(who, operation, "admin", InstanceScope.make(), allowed);
  const scope = Option.match(project, {
    onNone: (): AccessScope => InstanceScope.make(),
    onSome: (id) => ProjectScope.make({ project: id }),
  });
  return entryFor(who, operation, "maintain", scope, allowed);
};

/** Returns whether `who` may talk to the supervisor in `scope` now. */
export const converseEntry = (
  who: Pick<Viewer, "grants" | "admits">,
  scope: AccessScope,
  member: boolean,
): Can =>
  entryFor(
    who,
    "conversation.startConversation",
    conversationPermissions.startConversation,
    scope,
    member ? allowed : refused(coreMessage("auth.member_required", { action: "converse" })),
  );

/** What a run's state allows besides its stored state: its failure and its capacity wait. */
export interface RunFacts {
  readonly state: RunState.RunState;
  /** Whether the run's latest attempt failed and nobody resolved that failure. */
  readonly unresolved: boolean;
  /** Whether the run waits for provider capacity, so a retry starts its next attempt now. */
  readonly waitingForCapacity: boolean;
}

/**
 * Returns what a run's state allows, by operation ID, before any member's permission. Every
 * member reads the same entries; the `personal*` functions add the member's permission.
 */
export const runStateCan = ({ state, unresolved, waitingForCapacity }: RunFacts): RunCan => {
  const actions = RunState.operatorActions(state);
  const notFailed = refused(coreMessage("run.not_failed", {}));
  const resolved = refused(coreMessage("run.failure_resolved", {}));
  const retry =
    actions.retry || waitingForCapacity ? allowed : refused(coreMessage("run.not_retryable", {}));
  /** The entry of an action on the latest failure, which `applies` narrows further. */
  const onFailure = (applies: boolean, otherwise: Can): Can =>
    !actions.resolveFailure ? notFailed : !unresolved ? resolved : applies ? allowed : otherwise;
  return {
    approve: actions.approve
      ? allowed
      : refused(coreMessage("run.not_waiting", { state: state._tag })),
    retry,
    retryWithCurrentAgent: retry,
    editAndRetry: retry,
    resolveFailure: onFailure(true, allowed),
    applyCiLabels: onFailure(
      actions.applyCiLabels,
      refused(coreMessage("run.ci_not_unfinished", {})),
    ),
    pickOutcome: onFailure(actions.pickOutcome, refused(coreMessage("run.no_outcome_to_pick", {}))),
    cancel: actions.cancel ? allowed : refused(coreMessage("run.closed", {})),
    runAgain: actions.runAgain ? allowed : refused(coreMessage("run.not_finished", {})),
    intervene: state._tag === "Running" ? allowed : refused(coreMessage("run.not_running", {})),
  };
};

/** The Worker facts that decide whether preflight can run on it now. */
export interface WorkerFacts {
  readonly name: WorkerName;
  /** Whether a preflight is queued or running on the Worker. */
  readonly preflightRunning: boolean;
  /** The Worker's occupied slots, or none while the scheduler runs no Attempts. */
  readonly leased: Option.Option<number>;
}

/**
 * Returns what a Worker's state allows, before any member's permission: preflight runs on an idle
 * Worker of a running scheduler, one at a time.
 */
export const workerStateCan = ({ name, preflightRunning, leased }: WorkerFacts): WorkerCan => ({
  runPreflight: preflightRunning
    ? refused(coreMessage("usine.worker_preflight_running", { worker: name }))
    : Option.match(leased, {
        onNone: () => refused(coreMessage("usine.worker_preflight_unavailable", { worker: name })),
        onSome: (running) =>
          running > 0
            ? refused(
                coreMessage("usine.worker_attempts_running", {
                  worker: name,
                  running,
                  action: "preflight",
                }),
              )
            : allowed,
      }),
});

const runScope = (viewer: Viewer, repository: RepositoryName) =>
  repositoryScope(viewer.instance, repository);

/**
 * Returns `can` with each entry for `viewer`: refused unless they hold the operation's declared
 * permission on the scope that `scope` gives the operation.
 */
const personalCan = <Operation extends WriteOperation>(
  viewer: Viewer,
  can: { readonly [K in Operation]: Can },
  scope: (operation: NoInfer<Operation>) => AccessScope,
): { readonly [K in Operation]: Can } =>
  Record.map(can, (entry, operation) =>
    entryFor(
      viewer,
      `operator.${operation}`,
      writeDeclarations[operation].permission,
      scope(operation),
      entry,
    ),
  );

const runCanFor = (viewer: Viewer, run: Pick<RunSummaryView, "can" | "repository">): RunCan => {
  const scope = runScope(viewer, run.repository);
  return personalCan(viewer, run.can, () => scope);
};

const mergeOperation = "operator.mergePullRequest";

const personalRun = (viewer: Viewer, run: RunSummaryView) =>
  RunSummaryView.make({ ...run, can: runCanFor(viewer, run) });

/** Returns a run with its `can` for `viewer`. */
const personalRunView = (viewer: Viewer, run: RunView) =>
  RunView.make({ ...run, can: runCanFor(viewer, run) });

/** Returns a stalled item with the run of its reason, and the action that unblocks it, for `viewer`. */
const personalStall = (viewer: Viewer, stall: StalledItemView): StalledItemView => {
  const next: StallReasonView = Match.valueTags(stall.reason, {
    LoopPaused: (reason) =>
      LoopPausedView.make({
        ...reason,
        can: personalCan(viewer, reason.can, () => loopScope(stall.loop)),
      }),
    CycleBudgetUsedUp: (reason) =>
      CycleBudgetUsedUpView.make({
        ...reason,
        can: personalCan(viewer, reason.can, () => runScope(viewer, stall.repository)),
      }),
    WaitingForUpgrade: (reason) =>
      WaitingForUpgradeView.make({ ...reason, run: personalRun(viewer, reason.run) }),
    AwaitingApproval: (reason) =>
      AwaitingApprovalView.make({ ...reason, run: personalRun(viewer, reason.run) }),
    SuppressedForOperator: (reason) =>
      SuppressedForOperatorView.make({ ...reason, run: personalRun(viewer, reason.run) }),
    ConfigurationHeld: (reason) =>
      ConfigurationHeldView.make({ ...reason, run: personalRun(viewer, reason.run) }),
    RunFailed: (reason) => RunFailedView.make({ ...reason, run: personalRun(viewer, reason.run) }),
    ClosedUnchanged: (reason) =>
      ClosedUnchangedView.make({ ...reason, run: personalRun(viewer, reason.run) }),
    WaitingForStop: (reason) =>
      WaitingForStopView.make({ ...reason, run: personalRun(viewer, reason.run) }),
    QueuedForWorker: (reason) =>
      QueuedForWorkerView.make({ ...reason, run: personalRun(viewer, reason.run) }),
    BehindRun: (reason) => reason,
    AwaitingPoll: (reason) => reason,
  });
  return StalledItemView.make({
    ...stall,
    reason: next,
    action: stallAction(stall.loop, next, operationsRouteEntry(viewer)),
  });
};

/**
 * Returns whether `viewer` may make `write` of the entity `key` with `operation` now, by the rule
 * that the editor checks when it saves.
 */
const entityEntry = (
  viewer: Viewer,
  operation: string,
  key: ConfigurationEntityKey,
  write: EntityWrite,
): Can =>
  Option.match(entityWriteRequirement(key, write), {
    onNone: () => refused(accessDenied("admin", InstanceScope.make(), `operator.${operation}`)),
    onSome: ({ permission, scope }) =>
      entryFor(viewer, `operator.${operation}`, permission, scope, allowed),
  });

/** Returns what a loop's pause state allows, before any member's permission. */
export const loopStateCan = (loop: Pick<LoopView, "name" | "paused">) => {
  const state = (paused: boolean, code: "usine.loop_paused" | "usine.loop_not_paused"): Can =>
    paused === loop.paused ? allowed : refused(coreMessage(code, { loop: loop.name }));
  return {
    pause: state(false, "usine.loop_paused"),
    unpause: state(true, "usine.loop_not_paused"),
  };
};

/** Returns the `pause` and `unpause` entries of a loop for `viewer`. */
const loopCan = (viewer: Viewer, loop: Pick<LoopView, "name" | "paused">) =>
  personalCan(viewer, loopStateCan(loop), () => loopScope(loop.name));

/**
 * Returns a need with its `can` for `viewer`: its dismissal on the instance, and the operations on
 * its run or cycle-budget ask on the scope of their repository; and with the buttons of the core's
 * operations in its notice, each with its entry for `viewer`.
 */
const personalNeed = (viewer: Viewer, need: NeedView): NeedView => {
  // The server builds only the needs of its own contract, so it never has an unknown one.
  if (need._tag === "Unknown") return need;
  const route = operationsRouteEntry(viewer);
  return personalRepairs(
    viewer,
    withNeedActions(needCan(viewer, need), instanceEntry(viewer, "checkGitHubAccess"), route),
    route,
  );
};

/**
 * Returns whether `viewer` may call the plugin's operation of `action` now: refused when no loaded
 * plugin declares it, when they lack its permission on its scope, the project of the action's
 * repository or the instance, or when their credential doesn't list it; otherwise `route`, their
 * entry of the operations route.
 */
const pluginOperationEntry = (viewer: Viewer, action: OperationAction, route: Can): Can => {
  const declared = viewer.pluginOperations.get(action.operation);
  if (declared === undefined)
    return refused(coreMessage("operation.unknown", { operation: action.operation }));
  const { permission } = declared.descriptor;
  const scope = Option.match(action.repository, {
    onNone: () => InstanceScope.make(),
    onSome: (repository) => repositoryScope(viewer.instance, repository),
  });
  if (!permits(viewer.grants, permission, scope))
    return refused(accessDenied(permission, scope, action.operation));
  if (!viewer.lists(action.operation))
    return refused(operationNotGranted(action.operation, permission));
  return route;
};

/**
 * Returns a source failure's need with the `can` of each button of its plugin's operations for
 * `viewer`; a need of another kind comes back as it is.
 */
const personalRepairs = (viewer: Viewer, need: KnownNeedView, route: Can): KnownNeedView =>
  need._tag === "SourceFailureNeed"
    ? SourceFailureNeed.make({
        ...need,
        notice: Notice.make({
          ...need.notice,
          actions: need.notice.actions.map((action) =>
            action._tag === "Operation"
              ? OperationAction.make({
                  ...action,
                  can: pluginOperationEntry(viewer, action, route),
                })
              : action,
          ),
        }),
      })
    : need;

/** Returns a need with its `can` for `viewer`. */
const needCan = (viewer: Viewer, need: KnownNeedView): KnownNeedView => {
  const onSubject =
    (subject: AccessScope) =>
    (operation: WriteOperation): AccessScope =>
      operation === "dismissNeed" || operation === "undoDismissNeed"
        ? InstanceScope.make()
        : subject;
  const onInstance = onSubject(InstanceScope.make());
  return Match.valueTags(need, {
    BackgroundWaitNeed: (need) =>
      BackgroundWaitNeed.make({
        ...need,
        can: personalCan(viewer, need.can, onSubject(runScope(viewer, need.repository))),
      }),
    ApprovalNeed: (need) =>
      ApprovalNeed.make({
        ...need,
        can: personalCan(viewer, need.can, onSubject(runScope(viewer, need.repository))),
      }),
    EffectExpansionFailureNeed: (need) =>
      EffectExpansionFailureNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    EffectFailureNeed: (need) =>
      EffectFailureNeed.make({
        ...need,
        can: personalCan(viewer, need.can, onSubject(runScope(viewer, need.repository))),
      }),
    RunFailureNeed: (need) =>
      RunFailureNeed.make({
        ...need,
        can: personalCan(viewer, need.can, onSubject(runScope(viewer, need.repository))),
      }),
    CycleBudgetNeed: (need) =>
      CycleBudgetNeed.make({
        ...need,
        can: personalCan(viewer, need.can, onSubject(runScope(viewer, need.ask.repository))),
      }),
    UnconfiguredWorkerNeed: (need) =>
      UnconfiguredWorkerNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    GitHubAccessNeed: (need) =>
      GitHubAccessNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    GitHubAccessCheckFailedNeed: (need) =>
      GitHubAccessCheckFailedNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    GitHubTokenNeed: (need) =>
      GitHubTokenNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    PermissionRequestNeed: (need) => need,
    UpgradeDrainNeed: (need) =>
      UpgradeDrainNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    ProviderCapacityNeed: (need) =>
      ProviderCapacityNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    CheckRunsWithheldNeed: (need) =>
      CheckRunsWithheldNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    BoardProjectionNeed: (need) =>
      BoardProjectionNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    SourceFailureNeed: (need) =>
      SourceFailureNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    ConfigFileNeed: (need) =>
      ConfigFileNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    UnconfirmedStopNeed: (need) =>
      UnconfirmedStopNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    UnresponsiveWorkerNeed: (need) =>
      UnresponsiveWorkerNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    WorkerPreflightNeed: (need) =>
      WorkerPreflightNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    WorkerQuotaNeed: (need) =>
      WorkerQuotaNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    WorkerGatewayNeed: (need) =>
      WorkerGatewayNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    WorkerPausedNeed: (need) =>
      WorkerPausedNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
    PoolLimitNeed: (need) =>
      PoolLimitNeed.make({ ...need, can: personalCan(viewer, need.can, onInstance) }),
  });
};

/** Returns a board card with its runs and its `move` for `viewer`. */
const personalCard = (viewer: Viewer, card: BoardTaskView) =>
  BoardTaskView.make({
    ...card,
    run: card.run === null ? null : personalRun(viewer, card.run),
    runContext: card.runContext.map((run) => personalRun(viewer, run)),
    can: {
      move: entryFor(
        viewer,
        "operator.moveProjectItem",
        writeDeclarations.moveProjectItem.permission,
        runScope(viewer, card.repository),
        card.can.move,
      ),
    },
  });

/** Returns board cards, such as a page of a lane, each with its `can` for `viewer`. */
export const personalCards = (
  viewer: Viewer,
  cards: ReadonlyArray<BoardTaskView>,
): ReadonlyArray<BoardTaskView> => cards.map((card) => personalCard(viewer, card));

/** Returns runs, such as a page of a task's runs, each with its `can` for `viewer`. */
export const personalRuns = (
  viewer: Viewer,
  runs: ReadonlyArray<RunSummaryView>,
): ReadonlyArray<RunSummaryView> => runs.map((run) => personalRun(viewer, run));

/**
 * Returns a project with its runs and cards, what `viewer` may create in it, and whether they may
 * talk in its scope.
 */
export const personalProject = (viewer: Viewer, project: ProjectView): ProjectView => {
  const id = Option.fromUndefinedOr(project.id);
  const scope = Option.match(id, {
    onNone: () => runScope(viewer, project.repository),
    onSome: (id) => ProjectScope.make({ project: id }),
  });
  return ProjectView.make({
    ...project,
    runs: personalRuns(viewer, project.runs),
    board: BoardView.make({
      ...project.board,
      lanes: project.board.lanes.map((lane) =>
        lane._tag === "WritableBoardLane"
          ? WritableBoardLaneView.make({ ...lane, items: personalCards(viewer, lane.items) })
          : ReadOnlyBoardLaneView.make({ ...lane, items: personalCards(viewer, lane.items) }),
      ),
    }),
    can: {
      createIssue: entryFor(
        viewer,
        "operator.createIssue",
        writeDeclarations.createIssue.permission,
        scope,
        allowed,
      ),
      createEntity: {
        loop: createEntityEntry(viewer, "loop", id),
        label: createEntityEntry(viewer, "label", id),
      },
      converse: converseEntry(viewer, scope, viewer.member),
    },
  });
};

/** Returns an overview with its projects, loops, and needs, each with its `can` for `viewer`. */
export const personalOverview = (viewer: Viewer, overview: FactoryOverview): FactoryOverview => {
  const personal = {
    projects: overview.projects.map((project) => personalProject(viewer, project)),
    loops: overview.loops.map((loop) => LoopView.make({ ...loop, can: loopCan(viewer, loop) })),
    needsYou: overview.needsYou.map((need) => personalNeed(viewer, need)),
    dismissedNeeds: overview.dismissedNeeds.map((need) => personalNeed(viewer, need)),
  };
  return overview._tag === "Ready"
    ? ReadyOverview.make({ ...overview, ...personal })
    : NeedsSetupOverview.make({ ...overview, ...personal });
};

/** Returns the desk with the runs and stalled items it holds, each with its `can` for `viewer`. */
export const personalDesk = (viewer: Viewer, desk: DeskView): DeskView =>
  DeskView.make({
    ...desk,
    running: desk.running.map((running) =>
      RunningAttemptView.make({ ...running, run: personalRun(viewer, running.run) }),
    ),
    notMoving: desk.notMoving.map((stall) => personalStall(viewer, stall)),
    lastOutcomes: desk.lastOutcomes.map((closed) =>
      ClosedRunView.make({ ...closed, run: personalRun(viewer, closed.run) }),
    ),
  });

/** Returns a task with its runs, each with its `can` for `viewer`. */
export const personalTask = (viewer: Viewer, task: TaskView): TaskView =>
  TaskView.make({ ...task, runs: personalRuns(viewer, task.runs) });

/** Returns a task's summary with its runs, each with its `can` for `viewer`. */
export const personalTaskSummary = (viewer: Viewer, task: TaskSummaryView): TaskSummaryView =>
  TaskSummaryView.make({ ...task, runs: personalRuns(viewer, task.runs) });

/** Returns a run's detail with the run's `can` for `viewer`. */
export const personalRunDetail = (viewer: Viewer, detail: RunDetailView): RunDetailView =>
  RunDetailView.make({ ...detail, run: personalRunView(viewer, detail.run) });

/** Returns a run's brief with the run's `can` for `viewer`. */
export const personalRunBrief = (viewer: Viewer, brief: RunBriefView): RunBriefView =>
  RunBriefView.make({ ...brief, run: personalRun(viewer, brief.run) });

/** Returns a Worker with whether `viewer` may run its preflight now. */
const personalWorker = (viewer: Viewer, worker: WorkerConfigurationView) =>
  WorkerConfigurationView.make({
    ...worker,
    can: {
      runPreflight: entryFor(
        viewer,
        "operator.runWorkerPreflight",
        writeDeclarations.runWorkerPreflight.permission,
        InstanceScope.make(),
        worker.can.runPreflight,
      ),
    },
  });

/** Returns Workers, each with whether `viewer` may run its preflight now. */
export const personalWorkers = (
  viewer: Viewer,
  workers: ReadonlyArray<WorkerConfigurationView>,
): ReadonlyArray<WorkerConfigurationView> =>
  workers.map((worker) => personalWorker(viewer, worker));

/** Returns the plugins, each with whether `viewer` may run its preflight now. */
export const personalPlugins = (viewer: Viewer, view: PluginsView): PluginsView =>
  PluginsView.make({
    ...view,
    plugins: view.plugins.map((plugin) =>
      PluginView.make({
        ...plugin,
        can: {
          runPreflight: entryFor(
            viewer,
            "operator.runPluginPreflight",
            writeDeclarations.runPluginPreflight.permission,
            InstanceScope.make(),
            plugin.can.runPreflight,
          ),
        },
      }),
    ),
  });

/** Returns the configuration view with its loop files and Workers, each with its `can` for `viewer`. */
export const personalConfiguration = (
  viewer: Viewer,
  configuration: ConfigurationView,
): ConfigurationView =>
  ConfigurationView.make({
    ...configuration,
    loops: configuration.loops.map((loop) =>
      LoopFileView.make({ ...loop, can: loopCan(viewer, loop) }),
    ),
    workers: personalWorkers(viewer, configuration.workers),
  });

/** Returns a configuration entity with whether `viewer` may replace or delete it now. */
export const personalEntity = (
  viewer: Viewer,
  entity: ConfigurationEntityView,
): ConfigurationEntityView =>
  ConfigurationEntityView.make({
    ...entity,
    can: {
      // A project's maintainer may save a change of its lanes; the editor refuses other changes.
      replaceConfigurationEntity: entityEntry(
        viewer,
        "replaceConfigurationEntity",
        entity.key,
        "lanes",
      ),
      deleteConfigurationEntity: entityEntry(
        viewer,
        "deleteConfigurationEntity",
        entity.key,
        "entity",
      ),
    },
  });

/**
 * Returns a configuration revision with whether `viewer` may revert it now: they may make the
 * reverse of each change it made. A change that the revision doesn't show, because it is of
 * another project, counts as more than a change of lanes.
 */
export const personalRevision = (
  viewer: Viewer,
  revision: ConfigurationRevisionDetailView,
): ConfigurationRevisionDetailView =>
  ConfigurationRevisionDetailView.make({
    ...revision,
    can: {
      revertConfigurationRevision:
        revision.entities
          .map((key) => {
            const change = revision.changes.find((shown) => shown.key.key === key.key);
            const write =
              change === undefined
                ? "entity"
                : entityWriteOf({
                    before: Option.fromNullOr(change.before),
                    after: Option.fromNullOr(change.after),
                  });
            return entityEntry(viewer, "revertConfigurationRevision", key, write);
          })
          .find(({ allowed }) => !allowed) ?? revision.can.revertConfigurationRevision,
    },
  });

/**
 * Returns a merge check that `viewer`'s credential may act on. The check already answers for the
 * member's permission, before it reads GitHub.
 */
export const personalMergeCheck = (
  viewer: Viewer,
  check: PullRequestMergeCheckView,
): PullRequestMergeCheckView =>
  viewer.admits(mergeOperation)
    ? check
    : PullRequestMergeCheckView.make({
        ...check,
        can: {
          merge: refused(
            operationNotGranted(mergeOperation, writeDeclarations.mergePullRequest.permission),
          ),
        },
      });
