import {
  type AccessScope,
  InstanceScope,
  ProjectScope,
  type Permission,
  type PermissionGrant,
  permits,
} from "@usine/core/access";
import { type Can, allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import type { RepositoryName } from "@usine/core/repository";
import * as RunState from "@usine/core/run/state";
import { type RunCan, RunSummaryView, RunView } from "@usine/api/run";
import { PullRequestMergeCheckView } from "@usine/api/task";
import { BoardTaskView } from "@usine/api/board";
import { StalledItemView, type StallReasonView } from "@usine/api/desk";
import { NeedView } from "@usine/api/needs";
import { LoopView, ProjectView } from "@usine/api/overview";
import type { ConfigurationEntityKey, ConfigurationEntityKind } from "@usine/core/configuration";
import {
  ConfigurationEntityView,
  ConfigurationRevisionDetailView,
  LoopFileView,
} from "@usine/api/configuration";
import type { ProjectId } from "@usine/core/project";
import { conversationPermissions } from "./http.ts";
import type { LoadedInstance } from "@usine/config/instance";
import { Option, Predicate, Record, Schema } from "effect";
import { entityRequirement, loopScope, repositoryScope } from "./access.ts";
import { isWriteOperation, writeDeclarations } from "./operations/declarations.ts";

const message = (code: string, data: Schema.JsonObject, sentence: string) =>
  Message.make({ code: MessageCode.make(code), data, message: sentence });

/** The reason an action is refused to a member who lacks `permission` on `scope`. */
export const accessDenied = (permission: Permission, scope: AccessScope): Message =>
  scope._tag === "Project"
    ? message(
        "access.denied",
        { needs: permission, project: scope.project },
        `You need the ${permission} permission on ${scope.project}.`,
      )
    : message(
        "access.denied",
        { needs: permission },
        `You need the ${permission} permission on the instance.`,
      );

/** The reason an action is refused to a token whose operation ceiling leaves `operation` out. */
export const operationNotGranted = (operation: string): Message =>
  message("access.denied", { operation }, `This token can't call ${operation}.`);

/**
 * The member who reads a response: their grants, which operations their credential may call
 * (`admits` takes an ID such as `operator.approve`), and the instance whose projects give each
 * repository its scope.
 */
export interface Viewer extends Caller {
  readonly grants: ReadonlyArray<PermissionGrant>;
  readonly instance: LoadedInstance;
}

/** What the server knows of a request's credential beyond its grants. */
export interface Caller {
  /** Whether the credential may call an operation, by ID such as `operator.approve`. */
  readonly admits: (operation: string) => boolean;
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
  if (!permits(viewer.grants, permission, scope)) return refused(accessDenied(permission, scope));
  if (!viewer.admits(operation)) return refused(operationNotGranted(operation));
  return state;
};

/**
 * Returns whether `who` may create a configuration entity of `kind` now: a loop or a label needs
 * maintain on its project, or on the instance without one; a project needs maintain on the
 * instance, because nobody holds a grant on a project that doesn't exist yet; every other kind
 * needs admin.
 */
export const createEntityEntry = (
  who: Pick<Viewer, "grants" | "admits">,
  kind: ConfigurationEntityKind,
  project: Option.Option<ProjectId>,
): Can => {
  const scope = Option.match(project, {
    onNone: (): AccessScope => InstanceScope.make(),
    onSome: (id) => ProjectScope.make({ project: id }),
  });
  const permission: Permission =
    kind === "loop" || kind === "label" || kind === "project" ? "maintain" : "admin";
  return entryFor(
    who,
    "operator.replaceConfigurationEntity",
    permission,
    kind === "loop" || kind === "label" ? scope : InstanceScope.make(),
    allowed,
  );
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
    member
      ? allowed
      : refused(
          message(
            "conversation.member_required",
            {},
            "Sign in as a member to talk to the supervisor.",
          ),
        ),
  );

/** What a run's state allows besides its stored state: its failure and its capacity wait. */
export interface RunFacts {
  readonly state: RunState.RunState;
  /** Whether the run's latest attempt failed and nobody resolved that failure. */
  readonly unresolved: boolean;
  /** Whether the run waits for provider capacity, so a retry starts its next attempt now. */
  readonly waitingForCapacity: boolean;
}

const stateData = (state: RunState.RunState) => ({ state: state._tag });

/**
 * Returns what a run's state allows, by operation ID, before any member's permission. Every
 * member reads the same entries; {@link personalize} adds the member's permission.
 */
export const runStateCan = ({ state, unresolved, waitingForCapacity }: RunFacts): RunCan => {
  const actions = RunState.operatorActions(state);
  const notFailed = refused(
    message("run.not_failed", stateData(state), `This run hasn't failed; it is ${state._tag}.`),
  );
  const resolved = refused(
    message("run.failure_resolved", {}, "The latest failure of this run is already resolved."),
  );
  const retry =
    actions.retry || waitingForCapacity
      ? allowed
      : refused(
          message(
            "run.not_retryable",
            stateData(state),
            `Only a failed run, or one waiting for provider capacity, can be retried; this one is ${state._tag}.`,
          ),
        );
  /** The entry of an action on the latest failure, which `applies` narrows further. */
  const onFailure = (applies: boolean, otherwise: Can): Can =>
    !actions.resolveFailure ? notFailed : !unresolved ? resolved : applies ? allowed : otherwise;
  return {
    approve: actions.approve
      ? allowed
      : refused(
          message(
            "run.not_waiting",
            stateData(state),
            `This run isn't waiting for approval; it is ${state._tag}.`,
          ),
        ),
    retry,
    retryWithCurrentAgent: retry,
    editAndRetry: retry,
    resolveFailure: onFailure(true, allowed),
    applyCiLabels: onFailure(
      actions.applyCiLabels,
      refused(
        message(
          "run.ci_not_unfinished",
          {},
          "This run's failure didn't end a CI wait whose CI didn't finish.",
        ),
      ),
    ),
    pickOutcome: onFailure(
      actions.pickOutcome,
      refused(
        message(
          "run.no_outcome_to_pick",
          {},
          "This run's failure isn't a report without an outcome that usine could apply.",
        ),
      ),
    ),
    cancel: actions.cancel
      ? allowed
      : refused(
          message("run.closed", stateData(state), `This run is closed; it is ${state._tag}.`),
        ),
    runAgain: actions.runAgain
      ? allowed
      : refused(
          message(
            "run.not_finished",
            stateData(state),
            `Only a succeeded or canceled run can run again; this one is ${state._tag}.`,
          ),
        ),
    intervene:
      state._tag === "Running"
        ? allowed
        : refused(
            message(
              "run.not_running",
              stateData(state),
              `This run has no running attempt; it is ${state._tag}.`,
            ),
          ),
  };
};

const runScope = (viewer: Viewer, repository: RepositoryName) =>
  repositoryScope(viewer.instance, repository);

/** Returns `can` with each entry for `viewer`, on an object of `scope`. */
const personalCan = <Operation extends string>(
  viewer: Viewer,
  can: { readonly [K in Operation]: Can },
  scope: AccessScope,
  permission: (operation: Operation) => Permission,
  operationId: (operation: Operation) => string,
): { readonly [K in Operation]: Can } =>
  Record.map(can, (entry, operation) =>
    entryFor(viewer, operationId(operation), permission(operation), scope, entry),
  );

const runCanFor = (viewer: Viewer, run: Pick<RunSummaryView, "can" | "repository">): RunCan =>
  personalCan(
    viewer,
    run.can,
    runScope(viewer, run.repository),
    (operation) => writeDeclarations[operation].permission,
    (operation) => `operator.${operation}`,
  );

/** A value of an operator response: a primitive, a list, or a part. */
type ResponseValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | ResponsePart
  | PersonalView
  | ReadonlyArray<ResponseValue>;

/** A view that holds a `can`, which {@link personalPart} builds again for the viewer. */
type PersonalView =
  | RunView
  | RunSummaryView
  | PullRequestMergeCheckView
  | BoardTaskView
  | StalledItemView
  | NeedView
  | LoopView
  | ProjectView
  | ConfigurationEntityView
  | ConfigurationRevisionDetailView
  | LoopFileView;

/** A part of an operator response: a view, or an object inside one. */
interface ResponsePart {
  readonly [key: string]: ResponseValue;
}

const isPart = (value: ResponseValue): value is ResponsePart =>
  Predicate.isObject(value) && !Array.isArray(value);

const mergeOperation = "operator.mergePullRequest";

const isOpaque = (part: ResponsePart) =>
  part instanceof Date || part instanceof URL || part instanceof Map || part instanceof Set;

/** Returns a copy of `part`, an instance of a class of `Schema`, with `fields` replaced. */
const withFields = (part: ResponsePart, fields: ResponsePart): ResponsePart => {
  // SAFETY: the copy gets `part`'s prototype and every own field of `part`, as `part` has.
  const copy = Object.create(Object.getPrototypeOf(part) as ResponsePart | null) as ResponsePart;
  return Object.assign(copy, part, fields);
};

const isRunSummary = Schema.is(RunSummaryView);
const isRun = Schema.is(RunView);
const isMergeCheck = Schema.is(PullRequestMergeCheckView);
const isCard = Schema.is(BoardTaskView);
const isStall = Schema.is(StalledItemView);
const isNeed = Schema.is(NeedView);
const isLoop = Schema.is(LoopView);
const isEntity = Schema.is(ConfigurationEntityView);
const isLoopFile = Schema.is(LoopFileView);
const isRevision = Schema.is(ConfigurationRevisionDetailView);
const isProject = Schema.is(ProjectView);

const personalRun = (viewer: Viewer, run: RunSummaryView) =>
  RunSummaryView.make({ ...run, can: runCanFor(viewer, run) });

/** Returns `part`, an instance of a class of `Schema`, with `fields` replaced. */
const replaced = <A extends ResponsePart | StallReasonView | NeedView>(
  part: A,
  fields: Partial<A>,
): A => {
  // SAFETY: the copy gets `part`'s prototype and every own field of `part`, as `part` has.
  const copy = Object.create(Object.getPrototypeOf(part) as A | null) as A;
  return Object.assign(copy, part, fields);
};

/** Returns a stalled item with the run of its reason, and the action that unblocks it, for `viewer`. */
const personalStall = (viewer: Viewer, stall: StalledItemView): StalledItemView => {
  const reason = stall.reason;
  const next: StallReasonView =
    reason._tag === "LoopPaused"
      ? replaced(reason, {
          can: {
            unpause: entryFor(
              viewer,
              "operator.unpause",
              writeDeclarations.unpause.permission,
              loopScope(stall.loop),
              reason.can.unpause,
            ),
          },
        })
      : reason._tag === "CycleBudgetUsedUp"
        ? replaced(reason, {
            can: {
              resetCycleBudget: entryFor(
                viewer,
                "operator.resetCycleBudget",
                writeDeclarations.resetCycleBudget.permission,
                runScope(viewer, stall.repository),
                reason.can.resetCycleBudget,
              ),
            },
          })
        : "run" in reason
          ? replaced(reason, { run: personalRun(viewer, reason.run) })
          : reason;
  return StalledItemView.make({ ...stall, reason: next });
};

/**
 * Returns whether `viewer` may write the entity `key` with `operation` now: maintain on the
 * project of a project, loop, or label, and admin for every other kind.
 */
const entityEntry = (viewer: Viewer, operation: string, key: ConfigurationEntityKey): Can =>
  Option.match(entityRequirement(key, "maintain"), {
    onNone: () => refused(accessDenied("admin", InstanceScope.make())),
    onSome: ({ permission, scope }) =>
      entryFor(viewer, `operator.${operation}`, permission, scope, allowed),
  });

/** Returns the `pause` and `unpause` entries of a loop for `viewer`. */
const loopCan = (viewer: Viewer, loop: Pick<LoopView, "name" | "paused">) => {
  const scope = loopScope(loop.name);
  const state = (paused: boolean, code: string, sentence: string): Can =>
    paused === loop.paused ? allowed : refused(message(code, { loop: loop.name }, sentence));
  return {
    pause: entryFor(
      viewer,
      "operator.pause",
      writeDeclarations.pause.permission,
      scope,
      state(false, "loop.paused", `Loop ${loop.name} is already paused.`),
    ),
    unpause: entryFor(
      viewer,
      "operator.unpause",
      writeDeclarations.unpause.permission,
      scope,
      state(true, "loop.not_paused", `Loop ${loop.name} isn't paused.`),
    ),
  };
};

/** Returns a project with what `viewer` may create in it and whether they may talk in its scope. */
const personalProject = (viewer: Viewer, project: ProjectView): ProjectView => {
  const id = Option.fromUndefinedOr(project.id);
  const scope = Option.match(id, {
    onNone: () => runScope(viewer, project.repository),
    onSome: (id) => ProjectScope.make({ project: id }),
  });
  return ProjectView.make({
    ...project,
    can: {
      createEntity: {
        loop: createEntityEntry(viewer, "loop", id),
        label: createEntityEntry(viewer, "label", id),
      },
      converse: converseEntry(viewer, scope, viewer.member),
    },
  });
};

/**
 * Returns a need with its `can` for `viewer`: its dismissal on the instance, and the operations on
 * its run or cycle-budget ask on the scope of their repository.
 */
const personalNeed = (viewer: Viewer, need: NeedView): NeedView => {
  const subject =
    need._tag === "CycleBudgetNeed"
      ? runScope(viewer, need.ask.repository)
      : need._tag === "UnconfiguredWorkerNeed"
        ? InstanceScope.make()
        : "repository" in need
          ? runScope(viewer, need.repository)
          : InstanceScope.make();
  const entries: ReadonlyArray<readonly [string, Can]> = Object.entries(need.can);
  const can = Object.fromEntries(
    entries.map(([operation, entry]) => [
      operation,
      isWriteOperation(operation)
        ? entryFor(
            viewer,
            `operator.${operation}`,
            writeDeclarations[operation].permission,
            operation === "dismissNeed" || operation === "undoDismissNeed"
              ? InstanceScope.make()
              : subject,
            entry,
          )
        : entry,
    ]),
  );
  // SAFETY: `can` has the keys of `need.can`, each an entry, so it has the shape of `need.can`.
  return replaced<NeedView>(need, { can: can as NeedView["can"] });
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

/** Returns `part` with its `can` for `viewer`, or none when `part` holds no `can` of its own. */
const personalPart = (viewer: Viewer, part: ResponsePart): Option.Option<PersonalView> => {
  if (isRun(part)) return Option.some(RunView.make({ ...part, can: runCanFor(viewer, part) }));
  if (isRunSummary(part)) return Option.some(personalRun(viewer, part));
  if (isCard(part)) return Option.some(personalCard(viewer, part));
  if (isStall(part)) return Option.some(personalStall(viewer, part));
  if (isNeed(part)) return Option.some(personalNeed(viewer, part));
  if (isLoop(part)) return Option.some(LoopView.make({ ...part, can: loopCan(viewer, part) }));
  if (isLoopFile(part))
    return Option.some(LoopFileView.make({ ...part, can: loopCan(viewer, part) }));
  if (isEntity(part))
    return Option.some(
      ConfigurationEntityView.make({
        ...part,
        can: {
          replaceConfigurationEntity: entityEntry(viewer, "replaceConfigurationEntity", part.key),
          deleteConfigurationEntity: entityEntry(viewer, "deleteConfigurationEntity", part.key),
        },
      }),
    );
  if (isRevision(part))
    return Option.some(
      ConfigurationRevisionDetailView.make({
        ...part,
        can: {
          revertConfigurationRevision:
            part.entities
              .map((key) => entityEntry(viewer, "revertConfigurationRevision", key))
              .find(({ allowed }) => !allowed) ?? part.can.revertConfigurationRevision,
        },
      }),
    );
  // The merge check already answers for the member's permission, before it reads GitHub.
  if (isMergeCheck(part) && !viewer.admits(mergeOperation))
    return Option.some(
      PullRequestMergeCheckView.make({
        ...part,
        can: { merge: refused(operationNotGranted(mergeOperation)) },
      }),
    );
  return Option.none();
};

const personalValue = (viewer: Viewer, current: ResponseValue): ResponseValue => {
  if (Array.isArray(current)) {
    let changed = false;
    const next = current.map((element: ResponseValue) => {
      const mapped = personalValue(viewer, element);
      if (mapped !== element) changed = true;
      return mapped;
    });
    return changed ? next : current;
  }
  if (!isPart(current) || isOpaque(current)) return current;
  const own = personalPart(viewer, current);
  if (Option.isSome(own)) return own.value;
  const changes: Array<readonly [string, ResponseValue]> = [];
  for (const [key, child] of Object.entries(current)) {
    const mapped = personalValue(viewer, child);
    if (mapped !== child) changes.push([key, mapped]);
  }
  const walked = changes.length === 0 ? current : withFields(current, Object.fromEntries(changes));
  // A project holds cards and runs, which are personal too, so it is personalized after them.
  return isProject(walked) ? personalProject(viewer, walked) : walked;
};

/**
 * Returns `value`, a response of the operator API, with each `can` that it holds for `viewer`:
 * an entry stays as the object's state gives it only when the viewer has the operation's
 * permission on the object's scope and their credential may call it. Shares every part that
 * holds no `can`.
 */
export const personalize = <A>(viewer: Viewer, value: A): A => {
  // SAFETY: an operator response is data that its endpoint's schema built: primitives, lists, and
  // objects. `personalValue` keeps the shape of every part and replaces only `can` entries.
  const personal = personalValue(viewer, value as ResponseValue);
  // SAFETY: as above, the result has the shape of `value`.
  return personal as A;
};
