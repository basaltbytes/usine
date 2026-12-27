import {
  PermissionRequestNeed,
  ApprovalNeed,
  BackgroundWaitNeed,
  BoardProjectionNeed,
  CheckRunsWithheldNeed,
  ConfigFileNeed,
  CycleBudgetNeed,
  GitHubAccessCheckFailedNeed,
  GitHubAccessNeed,
  GitHubTokenNeed,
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
  needCompletionKeys,
  type KnownNeedView,
} from "@usine/api/needs";
import type { AttemptSummaryView, RunSummaryView } from "@usine/api/run";
import { Match, Schema, Struct } from "effect";
import { allowed, refused } from "@usine/core/can";
import { coreMessage } from "@usine/api/messages";

/** The fields of a need without those that the server adds once it knows the reader's projects. */
const fact = <
  F extends Schema.Struct.Fields & {
    readonly [K in (typeof needCompletionKeys)[number]]: Schema.Top;
  },
>(
  fields: F,
) => Schema.Struct(Struct.omit(fields, needCompletionKeys));

export const GitHubAccessFact = fact(GitHubAccessNeed.fields);
export type GitHubAccessFact = typeof GitHubAccessFact.Type;
export const GitHubAccessCheckFailedFact = fact(GitHubAccessCheckFailedNeed.fields);
export type GitHubAccessCheckFailedFact = typeof GitHubAccessCheckFailedFact.Type;
export const GitHubTokenFact = fact(GitHubTokenNeed.fields);
export type GitHubTokenFact = typeof GitHubTokenFact.Type;
export const UpgradeDrainFact = fact(UpgradeDrainNeed.fields);
export type UpgradeDrainFact = typeof UpgradeDrainFact.Type;
export const ProviderCapacityFact = fact(ProviderCapacityNeed.fields);
export type ProviderCapacityFact = typeof ProviderCapacityFact.Type;
export const CheckRunsWithheldFact = fact(CheckRunsWithheldNeed.fields);
export type CheckRunsWithheldFact = typeof CheckRunsWithheldFact.Type;
export const CycleBudgetFact = fact(CycleBudgetNeed.fields);
export type CycleBudgetFact = typeof CycleBudgetFact.Type;
export const BackgroundWaitFact = fact(BackgroundWaitNeed.fields);
export type BackgroundWaitFact = typeof BackgroundWaitFact.Type;
export const PermissionRequestFact = fact(PermissionRequestNeed.fields);
export const ApprovalFact = fact(ApprovalNeed.fields);
export type ApprovalFact = typeof ApprovalFact.Type;
/** Returns the fields of a need that say which brain and worker `attempt` runs on, and since when. */
export const attemptAtWork = ({
  brain,
  worker,
  startedAt,
}: Pick<AttemptSummaryView, "brain" | "worker" | "startedAt">) => ({ brain, worker, startedAt });
/** Returns the fields of a need that say who works on `run`: its newest attempt, or its agent. */
export const runAtWork = (
  run: Pick<RunSummaryView, "agentBrain" | "attempts">,
): Pick<ApprovalFact, "brain" | "worker" | "startedAt"> => {
  const attempt = run.attempts.at(-1);
  return attempt === undefined
    ? { brain: run.agentBrain, worker: null, startedAt: null }
    : attemptAtWork(attempt);
};
export const BoardProjectionFact = fact(BoardProjectionNeed.fields);
export type BoardProjectionFact = typeof BoardProjectionFact.Type;
export const EffectExpansionFailureFact = fact(EffectExpansionFailureNeed.fields);
export const EffectFailureFact = fact(EffectFailureNeed.fields);
export const RunFailureFact = fact(RunFailureNeed.fields);
export type RunFailureFact = typeof RunFailureFact.Type;
export const SourceFailureFact = fact(SourceFailureNeed.fields);
export type SourceFailureFact = typeof SourceFailureFact.Type;
export const ConfigFileFact = fact(ConfigFileNeed.fields);
export type ConfigFileFact = typeof ConfigFileFact.Type;
export const UnconfiguredWorkerFact = fact(UnconfiguredWorkerNeed.fields);
export type UnconfiguredWorkerFact = typeof UnconfiguredWorkerFact.Type;
export const UnconfirmedStopFact = fact(UnconfirmedStopNeed.fields);
export type UnconfirmedStopFact = typeof UnconfirmedStopFact.Type;
export const UnresponsiveWorkerFact = fact(UnresponsiveWorkerNeed.fields);
export type UnresponsiveWorkerFact = typeof UnresponsiveWorkerFact.Type;
export const WorkerPreflightFact = fact(WorkerPreflightNeed.fields);
export type WorkerPreflightFact = typeof WorkerPreflightFact.Type;
export const WorkerQuotaFact = fact(WorkerQuotaNeed.fields);
export type WorkerQuotaFact = typeof WorkerQuotaFact.Type;
export const WorkerGatewayFact = fact(WorkerGatewayNeed.fields);
export type WorkerGatewayFact = typeof WorkerGatewayFact.Type;
export const WorkerPausedFact = fact(WorkerPausedNeed.fields);
export type WorkerPausedFact = typeof WorkerPausedFact.Type;
export const PoolLimitFact = fact(PoolLimitNeed.fields);
export type PoolLimitFact = typeof PoolLimitFact.Type;

/**
 * What the server knows of a need before it completes it: the need's own fields, without its
 * attention key, projects, and notice. The attention revision is the JSON of this record.
 */
export const NeedFact = Schema.Union([
  GitHubAccessFact,
  GitHubAccessCheckFailedFact,
  GitHubTokenFact,
  UpgradeDrainFact,
  ProviderCapacityFact,
  CheckRunsWithheldFact,
  CycleBudgetFact,
  PermissionRequestFact,
  ApprovalFact,
  BackgroundWaitFact,
  BoardProjectionFact,
  RunFailureFact,
  EffectExpansionFailureFact,
  EffectFailureFact,
  SourceFailureFact,
  ConfigFileFact,
  UnconfiguredWorkerFact,
  UnconfirmedStopFact,
  UnresponsiveWorkerFact,
  WorkerPreflightFact,
  WorkerQuotaFact,
  WorkerGatewayFact,
  WorkerPausedFact,
  PoolLimitFact,
]);
export type NeedFact = typeof NeedFact.Type;

/** The fields that complete a need; `can` holds the entries of its dismissal. */
export type NeedCompletion = Pick<KnownNeedView, "attention" | "projects" | "notice"> & {
  readonly can: Pick<KnownNeedView["can"], "dismissNeed" | "undoDismissNeed">;
};

/** Returns what a need's dismissal state allows: dismissing it, or undoing its dismissal. */
export const dismissalCan = (dismissed: boolean) => ({
  dismissNeed: dismissed ? refused(coreMessage("usine.need_dismissed", {})) : allowed,
  undoDismissNeed: dismissed ? allowed : refused(coreMessage("usine.need_not_dismissed", {})),
});

/** The entry of an operation that a run failure's kind doesn't offer. */
const notOffered = (operation: "applyCiLabels" | "pickOutcome") =>
  refused(
    coreMessage(
      operation === "applyCiLabels" ? "run.ci_not_unfinished" : "run.no_outcome_to_pick",
      {},
    ),
  );

/** Returns the need of `fact` with `completion`. */
export const completeNeed = (fact: NeedFact, completion: NeedCompletion): KnownNeedView =>
  Match.valueTags(fact, {
    GitHubAccessNeed: (need) => GitHubAccessNeed.make({ ...need, ...completion }),
    GitHubAccessCheckFailedNeed: (need) =>
      GitHubAccessCheckFailedNeed.make({ ...need, ...completion }),
    GitHubTokenNeed: (need) => GitHubTokenNeed.make({ ...need, ...completion }),
    UpgradeDrainNeed: (need) => UpgradeDrainNeed.make({ ...need, ...completion }),
    ProviderCapacityNeed: (need) => ProviderCapacityNeed.make({ ...need, ...completion }),
    CheckRunsWithheldNeed: (need) => CheckRunsWithheldNeed.make({ ...need, ...completion }),
    // The ask is unanswered while the need exists.
    CycleBudgetNeed: (need) =>
      CycleBudgetNeed.make({
        ...need,
        ...completion,
        can: { ...completion.can, resetCycleBudget: allowed },
      }),
    BackgroundWaitNeed: (need) =>
      BackgroundWaitNeed.make({
        ...need,
        ...completion,
        can: { ...completion.can, intervene: allowed },
      }),
    PermissionRequestNeed: (need) => {
      const answer = refused(coreMessage("supervisor.answer_required", {}));
      return PermissionRequestNeed.make({
        ...need,
        ...completion,
        can: { dismissNeed: answer, undoDismissNeed: answer },
      });
    },
    // The run waits for approval while the need exists.
    ApprovalNeed: (need) =>
      ApprovalNeed.make({
        ...need,
        ...completion,
        can: { ...completion.can, approve: allowed, cancel: allowed },
      }),
    BoardProjectionNeed: (need) => BoardProjectionNeed.make({ ...need, ...completion }),
    EffectExpansionFailureNeed: (need) =>
      EffectExpansionFailureNeed.make({ ...need, ...completion }),
    EffectFailureNeed: (need) =>
      EffectFailureNeed.make({
        ...need,
        ...completion,
        can: {
          ...completion.can,
          retryEffect: need.retryable
            ? allowed
            : refused(
                coreMessage("effect.not_retryable", {
                  applicationId: need.applicationId,
                  state: need.state,
                }),
              ),
        },
      }),
    // The run's latest failure is unresolved while the need exists.
    RunFailureNeed: (need) =>
      RunFailureNeed.make({
        ...need,
        ...completion,
        can: {
          ...completion.can,
          retry: allowed,
          resolveFailure: allowed,
          rerunWorkflow:
            (need.incompleteWorkflowRunIds?.length ?? 0) > 0
              ? allowed
              : refused(coreMessage("run.no_workflow_to_rerun", {})),
          applyCiLabels:
            need.unfinishedCiAttemptId === undefined ? notOffered("applyCiLabels") : allowed,
          pickOutcome: need.outcomePick === undefined ? notOffered("pickOutcome") : allowed,
        },
      }),
    SourceFailureNeed: (need) => SourceFailureNeed.make({ ...need, ...completion }),
    ConfigFileNeed: (need) => ConfigFileNeed.make({ ...need, ...completion }),
    // Leftovers can be discarded once no attempt runs on the worker.
    UnconfiguredWorkerNeed: (need) =>
      UnconfiguredWorkerNeed.make({
        ...need,
        ...completion,
        can: {
          ...completion.can,
          discardLeftovers:
            need.running === 0
              ? allowed
              : refused(
                  coreMessage("usine.worker_attempts_running", {
                    worker: need.worker,
                    running: need.running,
                    action: "discard_leftovers",
                  }),
                ),
        },
      }),
    UnconfirmedStopNeed: (need) => UnconfirmedStopNeed.make({ ...need, ...completion }),
    UnresponsiveWorkerNeed: (need) => UnresponsiveWorkerNeed.make({ ...need, ...completion }),
    WorkerPreflightNeed: (need) => WorkerPreflightNeed.make({ ...need, ...completion }),
    WorkerQuotaNeed: (need) => WorkerQuotaNeed.make({ ...need, ...completion }),
    WorkerGatewayNeed: (need) => WorkerGatewayNeed.make({ ...need, ...completion }),
    WorkerPausedNeed: (need) => WorkerPausedNeed.make({ ...need, ...completion }),
    PoolLimitNeed: (need) => PoolLimitNeed.make({ ...need, ...completion }),
  });
