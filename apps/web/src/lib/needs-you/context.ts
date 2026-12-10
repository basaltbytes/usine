import type { NeedView } from "@usine/api/needs";
import type { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { Match } from "effect";

/** The repository and the run that a need's row names beside its notice. */
export interface NeedContext {
  readonly repository: RepositoryName | null;
  readonly runId: RunId | null;
}

const none: NeedContext = { repository: null, runId: null };

/** Returns the repository and the run that `need` is about, from its typed fields. */
export const needContext = (need: NeedView): NeedContext =>
  Match.valueTags(need, {
    ApprovalNeed: ({ repository, runId }) => ({ repository, runId }),
    RunFailureNeed: ({ repository, runId }) => ({ repository, runId }),
    UnconfirmedStopNeed: ({ repository, runId }) => ({ repository, runId }),
    CycleBudgetNeed: ({ ask }) => ({ repository: ask.repository, runId: null }),
    BoardProjectionNeed: ({ failure }) => ({ repository: failure.repository, runId: null }),
    PollFailureNeed: ({ failure }) => ({ repository: failure.repository, runId: null }),
    PreflightFindingNeed: ({ finding }) => ({ repository: finding.repository, runId: null }),
    ScheduleFailureNeed: ({ failure }) => ({
      repository: failure._tag === "ScheduleTickFailure" ? failure.repository : null,
      runId: null,
    }),
    GitHubAccessNeed: () => none,
    GitHubAccessCheckFailedNeed: () => none,
    GitHubTokenNeed: () => none,
    UpgradeDrainNeed: () => none,
    ProviderCapacityNeed: () => none,
    WebhookSilenceNeed: () => none,
    CheckRunsWithheldNeed: () => none,
    PoolLimitNeed: () => none,
    ConfigFileNeed: () => none,
    UnconfiguredWorkerNeed: () => none,
    UnresponsiveWorkerNeed: () => none,
    WorkerPreflightNeed: () => none,
    WorkerQuotaNeed: () => none,
    WorkerGatewayNeed: () => none,
    WorkerPausedNeed: () => none,
  });
