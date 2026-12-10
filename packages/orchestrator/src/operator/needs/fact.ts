import {
  ApprovalNeed,
  BoardProjectionNeed,
  CheckRunsWithheldNeed,
  ConfigFileNeed,
  CycleBudgetNeed,
  GitHubAccessCheckFailedNeed,
  GitHubAccessNeed,
  GitHubTokenNeed,
  PollFailureNeed,
  PoolLimitNeed,
  PreflightFindingNeed,
  ProviderCapacityNeed,
  RunFailureNeed,
  ScheduleFailureNeed,
  UnconfiguredWorkerNeed,
  UnconfirmedStopNeed,
  UnresponsiveWorkerNeed,
  UpgradeDrainNeed,
  WebhookSilenceNeed,
  WorkerGatewayNeed,
  WorkerPausedNeed,
  WorkerPreflightNeed,
  WorkerQuotaNeed,
  needCompletionKeys,
  type NeedView,
} from "@usine/api/needs";
import { Match, Schema, Struct } from "effect";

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
export const WebhookSilenceFact = fact(WebhookSilenceNeed.fields);
export type WebhookSilenceFact = typeof WebhookSilenceFact.Type;
export const CheckRunsWithheldFact = fact(CheckRunsWithheldNeed.fields);
export type CheckRunsWithheldFact = typeof CheckRunsWithheldFact.Type;
export const CycleBudgetFact = fact(CycleBudgetNeed.fields);
export type CycleBudgetFact = typeof CycleBudgetFact.Type;
export const ApprovalFact = fact(ApprovalNeed.fields);
export type ApprovalFact = typeof ApprovalFact.Type;
export const BoardProjectionFact = fact(BoardProjectionNeed.fields);
export type BoardProjectionFact = typeof BoardProjectionFact.Type;
export const RunFailureFact = fact(RunFailureNeed.fields);
export type RunFailureFact = typeof RunFailureFact.Type;
export const PollFailureFact = fact(PollFailureNeed.fields);
export type PollFailureFact = typeof PollFailureFact.Type;
export const PreflightFindingFact = fact(PreflightFindingNeed.fields);
export type PreflightFindingFact = typeof PreflightFindingFact.Type;
export const ScheduleFailureFact = fact(ScheduleFailureNeed.fields);
export type ScheduleFailureFact = typeof ScheduleFailureFact.Type;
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
  WebhookSilenceFact,
  CheckRunsWithheldFact,
  CycleBudgetFact,
  ApprovalFact,
  BoardProjectionFact,
  RunFailureFact,
  PollFailureFact,
  PreflightFindingFact,
  ScheduleFailureFact,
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

/** The fields that complete a need. */
export type NeedCompletion = Pick<NeedView, (typeof needCompletionKeys)[number]>;

/** Returns the need of `fact` with `completion`. */
export const completeNeed = (fact: NeedFact, completion: NeedCompletion): NeedView =>
  Match.valueTags(fact, {
    GitHubAccessNeed: (need) => GitHubAccessNeed.make({ ...need, ...completion }),
    GitHubAccessCheckFailedNeed: (need) =>
      GitHubAccessCheckFailedNeed.make({ ...need, ...completion }),
    GitHubTokenNeed: (need) => GitHubTokenNeed.make({ ...need, ...completion }),
    UpgradeDrainNeed: (need) => UpgradeDrainNeed.make({ ...need, ...completion }),
    ProviderCapacityNeed: (need) => ProviderCapacityNeed.make({ ...need, ...completion }),
    WebhookSilenceNeed: (need) => WebhookSilenceNeed.make({ ...need, ...completion }),
    CheckRunsWithheldNeed: (need) => CheckRunsWithheldNeed.make({ ...need, ...completion }),
    CycleBudgetNeed: (need) => CycleBudgetNeed.make({ ...need, ...completion }),
    ApprovalNeed: (need) => ApprovalNeed.make({ ...need, ...completion }),
    BoardProjectionNeed: (need) => BoardProjectionNeed.make({ ...need, ...completion }),
    RunFailureNeed: (need) => RunFailureNeed.make({ ...need, ...completion }),
    PollFailureNeed: (need) => PollFailureNeed.make({ ...need, ...completion }),
    PreflightFindingNeed: (need) => PreflightFindingNeed.make({ ...need, ...completion }),
    ScheduleFailureNeed: (need) => ScheduleFailureNeed.make({ ...need, ...completion }),
    ConfigFileNeed: (need) => ConfigFileNeed.make({ ...need, ...completion }),
    UnconfiguredWorkerNeed: (need) => UnconfiguredWorkerNeed.make({ ...need, ...completion }),
    UnconfirmedStopNeed: (need) => UnconfirmedStopNeed.make({ ...need, ...completion }),
    UnresponsiveWorkerNeed: (need) => UnresponsiveWorkerNeed.make({ ...need, ...completion }),
    WorkerPreflightNeed: (need) => WorkerPreflightNeed.make({ ...need, ...completion }),
    WorkerQuotaNeed: (need) => WorkerQuotaNeed.make({ ...need, ...completion }),
    WorkerGatewayNeed: (need) => WorkerGatewayNeed.make({ ...need, ...completion }),
    WorkerPausedNeed: (need) => WorkerPausedNeed.make({ ...need, ...completion }),
    PoolLimitNeed: (need) => PoolLimitNeed.make({ ...need, ...completion }),
  });
