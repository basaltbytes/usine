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
import { boardTaskRuns } from "@usine/api/board";
import {
  accessNeedRevision,
  accessRevisionRepositories,
  problemRepositories,
} from "./github-access/projection.ts";
import {
  NeedView,
  PoolLimitNeed,
  POOL_LIMIT_WARNING_PERCENT,
  RunFailureNeed,
} from "@usine/api/needs";
import type { RunSummaryView } from "@usine/api/run";
import { ProjectView, ReadyOverview } from "@usine/api/overview";

// The need is already validated; attention keys are derived synchronously.
// @effect-diagnostics-next-line schemaSync:off
const encodeNeed = Schema.encodeSync(NeedView);
// @effect-diagnostics-next-line schemaSync:off
const encodeRunFailure = Schema.encodeSync(RunFailureNeed);

/**
 * Identifies the condition to dismiss. Pool usage is grouped into threshold bands, a failed Run's
 * revision leaves out its CI fix Run, which changes while the failure stays the same, and a
 * capacity group at capacity keeps its revision until it stops refusing.
 */
export const attentionKey = (need: NeedView): AttentionKey => {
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
    Match.tag("RunFailureNeed", (failure) => Struct.omit(encodeRunFailure(failure), ["fixRun"])),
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

export const needRepositories = (need: NeedView) =>
  Match.valueTags(need, {
    GitHubAccessNeed: ({ problem }) => problemRepositories(problem),
    GitHubAccessCheckFailedNeed: () => [],
    GitHubTokenNeed: () => [],
    ApprovalNeed: ({ repository }) => [repository],
    RunFailureNeed: ({ repository }) => [repository],
    UnconfirmedStopNeed: ({ repository }) => [repository],
    CycleBudgetNeed: ({ ask }) => [ask.repository],
    BoardProjectionNeed: ({ failure }) => [failure.repository],
    PollFailureNeed: ({ failure }) => [failure.repository],
    PreflightFindingNeed: ({ finding }) => [finding.repository],
    ScheduleFailureNeed: ({ failure }) =>
      failure._tag === "ScheduleTickFailure" ? [failure.repository] : [],
    ConfigFileNeed: () => [],
    UnconfiguredWorkerNeed: () => [],
    WorkerPreflightNeed: () => [],
    WorkerQuotaNeed: () => [],
    WorkerGatewayNeed: () => [],
    WorkerPausedNeed: () => [],
    PoolLimitNeed: () => [],
    WebhookSilenceNeed: () => [],
    CheckRunsWithheldNeed: () => [],
    UpgradeDrainNeed: () => [],
    ProviderCapacityNeed: () => [],
    UnresponsiveWorkerNeed: ({ attempts }) => attempts.map(({ repository }) => repository),
  });

export const taskNeedsAttention = (
  task: {
    readonly items: ReadonlyArray<Pick<BoardTaskView["items"][number], "itemKey">>;
    readonly runs: ReadonlyArray<Pick<RunSummaryView, "id">>;
  },
  needs: ReadonlyArray<NeedView>,
): boolean =>
  needs.some((need) => {
    if (need._tag === "UnresponsiveWorkerNeed")
      return need.attempts.some(({ runId }) => task.runs.some(({ id }) => id === runId));
    if ("runId" in need) return task.runs.some(({ id }) => id === need.runId);
    if (need._tag === "CycleBudgetNeed")
      return task.items.some(({ itemKey }) => itemKey === need.ask.itemKey);
    if (need._tag === "BoardProjectionNeed")
      return task.items.some(({ itemKey }) => itemKey === need.failure.itemKey);
    return false;
  });

/** Keeps all attention badges consistent with the visible entries, preserving run actions. */
export const projectAttention = (
  projects: ReadonlyArray<ProjectView>,
  needsYou: ReadonlyArray<NeedView>,
): ReadonlyArray<ProjectView> => {
  const repositories = new Set(needsYou.flatMap(needRepositories));
  return projects.map((project) =>
    ProjectView.make({
      ...project,
      status: [project.repository, ...project.repositories].some((name) => repositories.has(name))
        ? "needs-you"
        : (project.runs ?? []).some(({ state }) => isOpenTag(state))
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

export const partitionNeeds = (
  needs: ReadonlyArray<NeedView>,
  acknowledgements: ReadonlyArray<Pick<AttentionKey, "id" | "revision">>,
) => {
  const dismissed = new Set(acknowledgements.map(({ id, revision }) => jsonKey([id, revision])));
  const needsYou: Array<NeedView> = [];
  const dismissedNeeds: Array<NeedView> = [];
  for (const need of needs) {
    const { id, revision } = attentionKey(need);
    (dismissed.has(jsonKey([id, revision])) ? dismissedNeeds : needsYou).push(need);
  }
  return { needsYou, dismissedNeeds };
};

/**
 * Returns a need for each window of `snapshots` at 80 percent or more that resets after `now`,
 * labelled from `pools`.
 */
export const poolLimitNeeds = (
  snapshots: ReadonlyArray<PoolRateLimitsUpdated>,
  now: DateTime.Utc,
  pools: ReadonlyArray<PoolDescriptor>,
): ReadonlyArray<PoolLimitNeed> =>
  snapshots.flatMap(({ pool, login, rateLimits }) =>
    (["primary", "secondary"] as const).flatMap((window) => {
      const limit = rateLimits[window];
      if (Option.isNone(limit) || limit.value.usedPercent < POOL_LIMIT_WARNING_PERCENT) return [];
      const { usedPercent, resetsAt } = limit.value;
      if (Option.isNone(resetsAt) || !DateTime.isGreaterThan(resetsAt.value, now)) return [];
      return [
        PoolLimitNeed.make({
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
    const { needsYou, dismissedNeeds } = partitionNeeds(needs, storedAcknowledgements);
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
        Schema.decodeOption(Schema.fromJsonString(NeedView))(key.revision),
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
