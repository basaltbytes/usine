import type { WaitingRequest } from "@usine/core/permission-request";
import { isOpenTag } from "@usine/core/run/state";
import { AttentionKey, AttentionRevision } from "@usine/core/attention";
import { jsonKey } from "@usine/core/json-key";
import { InstanceScope } from "@usine/core/access";
import type { ChangeAudience } from "@usine/core/changes";
import { declaredPool, type PoolDescriptor } from "@usine/core/agent/pool";
import type { PoolRateLimitsUpdated } from "@usine/core/agent/session";
import { type AttentionAcknowledgements } from "@usine/engine/attention";
import type { RunReader } from "@usine/engine/run-reader";
import { DateTime, Effect, Match, Option, Schema, Struct } from "effect";
import {
  BoardTaskView,
  BoardView,
  ReadOnlyBoardLaneView,
  WritableBoardLaneView,
} from "@usine/api/board";
import { boardTaskRuns, isTaskItemRun } from "@usine/api/board";
import {
  accessNeedRevision,
  accessRevisionRepositories,
  problemRepositories,
} from "./github-access/projection.ts";
import {
  agentAtWorkKeys,
  type KnownNeedView,
  type NeedView,
  POOL_LIMIT_WARNING_PERCENT,
  pullRequestProgressKeys,
} from "@usine/api/needs";
import type { RunSummaryView } from "@usine/api/run";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { canonicalRepositoryName } from "@usine/core/repository";
import { ProjectId, repositoryProjectSlug } from "@usine/core/project";
import {
  ApprovalFact,
  BackgroundWaitFact,
  completeNeed,
  CycleBudgetFact,
  dismissalCan,
  NeedFact,
  PermissionRequestFact,
  PoolLimitFact,
  RunFailureFact,
} from "./needs/fact.ts";
import { needNotice } from "./needs/notice.ts";
import { withNeedActions } from "./core-operations/actions.ts";
import { allowed } from "@usine/core/can";
import type { OperationName } from "@usine/core/plugin";
import type { LoadedPluginOperation } from "../plugins/operations/operations.ts";

// The need is already validated; attention keys are derived synchronously.
// @effect-diagnostics-next-line schemaSync:off
const encodeNeed = Schema.encodeSync(NeedFact);
// @effect-diagnostics-next-line schemaSync:off -- The need is already validated.
const encodeWorkedNeed = Schema.encodeSync(
  Schema.Union([ApprovalFact, BackgroundWaitFact, CycleBudgetFact, RunFailureFact]),
);

/**
 * Identifies the condition to dismiss. Pool usage is grouped into threshold bands, a failed Run's
 * revision leaves out its CI fix Run, which changes while the failure stays the same, a used
 * budget's revision leaves out the size and reviews of its pull request, the revisions of an
 * approval and a failed Run leave out the name that a plugin gives the item, no revision has the
 * agent that works on the need, and a capacity group at capacity keeps its revision until it stops
 * refusing.
 */
export const attentionKey = (need: NeedFact): AttentionKey => {
  const content = Match.value(need).pipe(
    Match.tag("PoolLimitNeed", (pool) => ({
      pool: pool.pool,
      window: pool.window,
      resetsAt: DateTime.formatIso(pool.resetsAt),
      band: [90, 95, 100].reduce(
        (band, threshold) => (pool.usedPercent >= threshold ? threshold : band),
        POOL_LIMIT_WARNING_PERCENT,
      ),
    })),
    Match.tag("ApprovalNeed", "BackgroundWaitNeed", "CycleBudgetNeed", "RunFailureNeed", (need) => {
      const encoded = encodeWorkedNeed(need);
      if (encoded._tag === "RunFailureNeed")
        return Struct.omit(encoded, ["fixRun", "outOfMemory", "source", ...agentAtWorkKeys]);
      if (encoded._tag === "ApprovalNeed")
        return Struct.omit(encoded, ["source", ...agentAtWorkKeys]);
      return encoded._tag === "CycleBudgetNeed"
        ? Struct.omit(encoded, [...pullRequestProgressKeys, ...agentAtWorkKeys])
        : Struct.omit(encoded, agentAtWorkKeys);
    }),
    // A dismissal holds while the group keeps refusing, through each test and new refusal.
    Match.tag("ProviderCapacityNeed", ({ id, since }) => ({ id, since })),
    // A dismissal holds while the checks keep failing, through each new failure.
    Match.tag("GitHubAccessCheckFailedNeed", ({ id, since }) => ({ id, since })),
    // A dismissal holds while polls keep failing for the token, whatever the reason.
    Match.tag("GitHubTokenNeed", ({ id, since }) => ({ id, since })),
    // A dismissal holds while later checks find the same problem, whatever GitHub's wording.
    Match.tag("GitHubAccessNeed", accessNeedRevision),
    Match.orElse(encodeNeed),
  );
  return AttentionKey.make({
    id: need.id,
    revision: AttentionRevision.make(jsonKey(content)),
  });
};

export const needRepositories = (need: NeedFact) =>
  Match.valueTags(need, {
    GitHubAccessNeed: ({ problem }) => problemRepositories(problem),
    GitHubAccessCheckFailedNeed: () => [],
    GitHubTokenNeed: () => [],
    BackgroundWaitNeed: ({ repository }) => [repository],
    ApprovalNeed: ({ repository }) => [repository],
    EffectExpansionFailureNeed: ({ repository }) => [repository],
    EffectFailureNeed: ({ repository }) => [repository],
    RunFailureNeed: ({ repository }) => [repository],
    UnconfirmedStopNeed: ({ repository }) => [repository],
    CycleBudgetNeed: ({ ask }) => [ask.repository],
    BoardProjectionNeed: ({ failure }) => [failure.repository],
    SourceFailureNeed: ({ failure }) => Option.toArray(failure.repository),
    ConfigFileNeed: () => [],
    UnconfiguredWorkerNeed: () => [],
    WorkerPreflightNeed: () => [],
    WorkerQuotaNeed: () => [],
    WorkerGatewayNeed: () => [],
    WorkerPausedNeed: () => [],
    PoolLimitNeed: () => [],
    CheckRunsWithheldNeed: () => [],
    PermissionRequestNeed: () => [],
    UpgradeDrainNeed: () => [],
    ProviderCapacityNeed: () => [],
    UnresponsiveWorkerNeed: ({ attempts }) => attempts.map(({ repository }) => repository),
  });

/**
 * Returns whether one of `needs` is on an item of `task` or on a run that worked on one. A need on a
 * run that only opened one of the task's issues marks the task of that run's own item instead.
 */
export const taskNeedsAttention = (
  task: {
    readonly items: ReadonlyArray<Pick<BoardTaskView["items"][number], "itemKey">>;
    readonly runs: ReadonlyArray<Pick<RunSummaryView, "id" | "itemKey">>;
  },
  needs: ReadonlyArray<NeedFact | NeedView>,
): boolean => {
  const own = new Set(task.runs.filter((run) => isTaskItemRun(task, run)).map(({ id }) => id));
  return needs.some((need) => {
    if (need._tag === "UnresponsiveWorkerNeed")
      return need.attempts.some(({ runId }) => own.has(runId));
    if ("runId" in need) return own.has(need.runId);
    if (need._tag === "CycleBudgetNeed")
      return task.items.some(({ itemKey }) => itemKey === need.ask.itemKey);
    if (need._tag === "BoardProjectionNeed")
      return task.items.some(({ itemKey }) => itemKey === need.failure.itemKey);
    return false;
  });
};

/** Returns the ID of `project`, or the slug of its repository in a repository-only projection. */
const projectIdOf = (project: ProjectView): ProjectId =>
  project.id ?? ProjectId.make(repositoryProjectSlug(project.repository));

/**
 * Returns the projects of `projects` that `need` affects: the projects that contain the
 * repositories it names, or every project for the GitHub token entry, a GitHub access entry whose
 * problem names no repository, and failing access checks, because each of them stops polling
 * every repository. Every other need that names no repository affects no project.
 */
export const needProjects = (
  need: NeedFact,
  projects: ReadonlyArray<ProjectView>,
): ReadonlyArray<ProjectId> => {
  const everyProject =
    need._tag === "GitHubTokenNeed" ||
    need._tag === "GitHubAccessCheckFailedNeed" ||
    (need._tag === "GitHubAccessNeed" && problemRepositories(need.problem).length === 0);
  if (everyProject) return projects.map(projectIdOf);
  const named = new Set(needRepositories(need).map(canonicalRepositoryName));
  return projects
    .filter((project) =>
      [project.repository, ...project.repositories].some((name) =>
        named.has(canonicalRepositoryName(name)),
      ),
    )
    .map(projectIdOf);
};

/**
 * Keeps all attention badges consistent with the visible entries, preserving run actions: a
 * project needs you when one of `needsYou` lists it in `projects`.
 */
export const projectAttention = (
  projects: ReadonlyArray<ProjectView>,
  needsYou: ReadonlyArray<NeedView>,
): ReadonlyArray<ProjectView> => {
  const marked = new Set(needsYou.flatMap((need) => need.projects));
  return projects.map((project) =>
    ProjectView.make({
      ...project,
      status: marked.has(projectIdOf(project))
        ? "needs-you"
        : project.runs.some(({ state }) => isOpenTag(state._tag))
          ? "active"
          : "clear",
      board: BoardView.make({
        ...project.board,
        lanes: project.board.lanes.map((lane) => {
          const items = lane.items.map((task) =>
            BoardTaskView.make({
              ...task,
              needsYou: taskNeedsAttention(
                { items: task.items, runs: boardTaskRuns(task) },
                needsYou,
              ),
            }),
          );
          return lane._tag === "WritableBoardLane"
            ? WritableBoardLaneView.make({ ...lane, items })
            : ReadOnlyBoardLaneView.make({ ...lane, items });
        }),
      }),
    }),
  );
};

/**
 * Completes each of `needs` with its attention key, the projects among `projects` that it affects,
 * and its notice, in which a source failure's repairs call operations of `pluginOperations`, and
 * splits them into those that need you and those that `acknowledgements` dismissed.
 */
export const partitionNeeds = (
  needs: ReadonlyArray<NeedFact>,
  acknowledgements: ReadonlyArray<Pick<AttentionKey, "id" | "revision">>,
  projects: ReadonlyArray<ProjectView>,
  pluginOperations: ReadonlyMap<OperationName, LoadedPluginOperation> = new Map(),
) => {
  const dismissed = new Set(acknowledgements.map(({ id, revision }) => jsonKey([id, revision])));
  const needsYou: Array<KnownNeedView> = [];
  const dismissedNeeds: Array<KnownNeedView> = [];
  for (const fact of needs) {
    const attention = attentionKey(fact);
    const isDismissed = dismissed.has(jsonKey([attention.id, attention.revision]));
    // The reader's permission comes in when the overview is personalized.
    const need = withNeedActions(
      completeNeed(fact, {
        attention,
        projects: needProjects(fact, projects),
        notice: needNotice(fact, pluginOperations),
        can: dismissalCan(isDismissed),
      }),
      allowed,
      allowed,
    );
    (isDismissed ? dismissedNeeds : needsYou).push(need);
  }
  return { needsYou, dismissedNeeds };
};

/** Adds the reader's pending decisions after the shared overview has been filtered. */
export const withPermissionRequests = (
  overview: ReadyOverview,
  requests: ReadonlyArray<WaitingRequest>,
) => {
  if (requests.length === 0) return overview;
  const needs = requests.map(({ id, conversation, call, requestedAt }) => {
    const fact = PermissionRequestFact.make({
      id: `permission:${id}`,
      request: id,
      conversation,
      summary: call.summary,
      target: call.target,
      since: requestedAt,
    });
    return completeNeed(fact, {
      attention: attentionKey(fact),
      notice: needNotice(fact),
      projects: call.scope._tag === "Project" ? [call.scope.project] : [],
      can: dismissalCan(false),
    });
  });
  const needsYou = [...overview.needsYou, ...needs];
  return ReadyOverview.make({
    ...overview,
    needsYou,
    projects: projectAttention(overview.projects, needsYou),
  });
};

/** Refreshes project and card attention when new needs arrive after the cached overview. */
export const appendProjectNeeds = Effect.fn("Operator.appendProjectNeeds")(function* (
  overview: ReadyOverview,
  needs: ReadonlyArray<NeedFact>,
  acknowledgements: Pick<AttentionAcknowledgements["Service"], "list">,
) {
  if (needs.length === 0) return overview;
  const storedAcknowledgements = yield* acknowledgements.list;
  const { needsYou, dismissedNeeds } = partitionNeeds(
    needs,
    storedAcknowledgements,
    overview.projects,
  );
  yield* Effect.annotateCurrentSpan({ visible: needsYou.length, dismissed: dismissedNeeds.length });
  const visible = [...overview.needsYou, ...needsYou];
  return ReadyOverview.make({
    ...overview,
    projects: projectAttention(overview.projects, visible),
    needsYou: visible,
    dismissedNeeds: [...overview.dismissedNeeds, ...dismissedNeeds],
  });
});

/**
 * Returns a need for each window of `snapshots` at 80 percent or more that resets after `now`,
 * labelled from `pools`.
 */
export const poolLimitNeeds = (
  snapshots: ReadonlyArray<PoolRateLimitsUpdated>,
  now: DateTime.Utc,
  pools: ReadonlyArray<PoolDescriptor>,
): ReadonlyArray<PoolLimitFact> =>
  snapshots.flatMap(({ pool, login, rateLimits }) =>
    (["primary", "secondary"] as const).flatMap((window) => {
      const limit = rateLimits[window];
      if (Option.isNone(limit) || limit.value.usedPercent < POOL_LIMIT_WARNING_PERCENT) return [];
      const { usedPercent, resetsAt } = limit.value;
      if (Option.isNone(resetsAt) || !DateTime.isGreaterThan(resetsAt.value, now)) return [];
      return [
        PoolLimitFact.make({
          id: `pool-limit:${pool}:${window}`,
          pool,
          label: declaredPool(pools, pool).label,
          login,
          window,
          usedPercent,
          resetsAt: resetsAt.value,
        }),
      ];
    }),
  );

export const poolAttentionFor = (
  reader: Pick<RunReader["Service"], "latestPoolRateLimits">,
  acknowledgements: Pick<AttentionAcknowledgements["Service"], "list">,
  pools: ReadonlyArray<PoolDescriptor>,
) =>
  Effect.fn("Operator.poolAttention")(function* (overview: ReadyOverview) {
    const snapshots = yield* reader.latestPoolRateLimits;
    yield* Effect.annotateCurrentSpan({ pools: snapshots.map(({ pool }) => pool) });
    const observedAt = yield* DateTime.now;
    const needs = poolLimitNeeds(snapshots, observedAt, pools);
    yield* Effect.logDebug("Refreshed pool attention", {
      snapshots: snapshots.map(({ pool, rateLimits: { primary, secondary } }) => ({
        pool,
        primary,
        secondary,
      })),
      activeWindows: needs.length,
    });
    if (needs.length === 0) return overview;
    const storedAcknowledgements = yield* acknowledgements.list;
    const { needsYou, dismissedNeeds } = partitionNeeds(
      needs,
      storedAcknowledgements,
      overview.projects,
    );
    return ReadyOverview.make({
      ...overview,
      needsYou: [...overview.needsYou, ...needsYou],
      dismissedNeeds: [...overview.dismissedNeeds, ...dismissedNeeds],
    });
  });

/** Uses the validated attention revision to scope dismissal notices like the displayed entry. */
export const attentionAudiences = (key: AttentionKey): ReadonlyArray<ChangeAudience> => {
  const repositories = Option.getOrElse(
    Option.orElse(
      Option.map(
        Schema.decodeOption(Schema.fromJsonString(NeedFact))(key.revision),
        needRepositories,
      ),
      () => accessRevisionRepositories(key.revision),
    ),
    () => [],
  );
  return repositories.length === 0
    ? [InstanceScope.make()]
    : repositories.map((repository) => ({ _tag: "Repository", repository }));
};
