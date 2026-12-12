import { WORKER_UNRESPONSIVE_PROBES } from "@usine/core/attempt/channel";
import type { Worker } from "@usine/config/factory";
import type { WorkerName } from "@usine/core/worker";
import type { AttentionAcknowledgements } from "@usine/engine/attention";
import type { RunReader } from "@usine/engine/run-reader";
import { TranscriptWorkerQuery } from "@usine/engine/transcript";
import { DateTime, Effect, Option } from "effect";
import { backgroundWaitsFor } from "./needs/background.ts";
import { partitionNeeds, projectAttention } from "./attention.ts";
import {
  type NeedFact,
  UnresponsiveWorkerFact,
  WorkerGatewayFact,
  WorkerPausedFact,
  WorkerPreflightFact,
  WorkerQuotaFact,
} from "./needs/fact.ts";
import { ReadyOverview } from "@usine/api/overview";
import type { WorkerStatus } from "../worker-status.ts";
import type { AttemptSummaryView } from "@usine/api/run";
import type { RunSummaryView } from "@usine/api/run";

export const workerAttentionFor = (
  reader: Pick<RunReader["Service"], "transcript">,
  acknowledgements: Pick<AttentionAcknowledgements["Service"], "list">,
  status: Pick<WorkerStatus["Service"], "unavailable" | "provisioning" | "preflights">,
) =>
  Effect.gen(function* () {
    const backgroundWaits = yield* backgroundWaitsFor(reader);
    return Effect.fn("Operator.workerAttention")(function* (
      overview: ReadyOverview,
      running: ReadonlyArray<
        Pick<RunSummaryView, "id" | "repository" | "loop" | "itemKey"> & {
          readonly attempts: ReadonlyArray<
            Pick<AttemptSummaryView, "id" | "worker" | "number" | "outcome">
          >;
        }
      >,
      workers: ReadonlyArray<Pick<Worker, "name" | "paused">>,
    ) {
      const declared = workers.map(({ name }) => name);
      const activity = yield* Effect.forEach(
        running.flatMap((run) =>
          run.attempts
            .filter((attempt) => attempt.outcome === null)
            .map((attempt) => ({ run, attempt })),
        ),
        Effect.fn("Operator.workerAttention.attempt")(function* ({ run, attempt }) {
          yield* Effect.annotateCurrentSpan({
            runId: run.id,
            attemptId: attempt.id,
            worker: attempt.worker,
          });
          const entries = yield* reader.transcript(
            TranscriptWorkerQuery.make({ attemptId: attempt.id }),
          );
          const waits = yield* backgroundWaits(run, attempt.id);
          const notice = entries.at(-1)?.envelope.payload;
          const silent =
            notice?._tag === "WorkerUnresponsive" &&
            notice.unansweredProbes >= WORKER_UNRESPONSIVE_PROBES
              ? [{ run, attempt, notice }]
              : [];
          return { silent, waits };
        }),
        { concurrency: 4 },
      );
      const silent = activity.flatMap(({ silent }) => silent);
      const unresponsive = new Map<WorkerName, UnresponsiveWorkerFact>();
      for (const { run, attempt, notice } of silent) {
        const previous = unresponsive.get(notice.worker);
        const lastAnsweredAt = DateTime.formatIso(notice.lastAnsweredAt);
        unresponsive.set(
          notice.worker,
          UnresponsiveWorkerFact.make({
            id: `unresponsive-worker:${notice.worker}`,
            worker: notice.worker,
            lastAnsweredAt:
              previous !== undefined && previous.lastAnsweredAt < lastAnsweredAt
                ? previous.lastAnsweredAt
                : lastAnsweredAt,
            attempts: [
              ...(previous?.attempts ?? []),
              {
                attemptId: attempt.id,
                attemptNumber: attempt.number,
                runId: run.id,
                repository: run.repository,
                loop: run.loop,
              },
            ],
          }),
        );
      }
      yield* Effect.logDebug("Read worker responsiveness", {
        workers: [...unresponsive.keys()],
        affectedAttempts: silent.length,
      });
      const needs: Array<NeedFact> = [
        ...unresponsive.values(),
        ...activity.flatMap(({ waits }) => waits),
        ...workers
          .filter(({ paused }) => paused)
          .map(({ name }) => WorkerPausedFact.make({ id: `worker-paused:${name}`, worker: name })),
      ];
      for (const { worker, message } of yield* status.unavailable) {
        if (!declared.includes(worker)) continue;
        needs.push(WorkerPreflightFact.make({ id: `worker-preflight:${worker}`, worker, message }));
      }
      for (const { worker, quota } of yield* status.provisioning) {
        if (declared.includes(worker) && Option.isSome(quota))
          needs.push(
            WorkerQuotaFact.make({ id: `worker-quota:${worker}`, worker, message: quota.value }),
          );
      }
      for (const { worker, gatewayUpgrade } of yield* status.preflights) {
        if (declared.includes(worker) && Option.isSome(gatewayUpgrade))
          needs.push(
            WorkerGatewayFact.make({
              id: `worker-gateway:${worker}`,
              worker,
              message: gatewayUpgrade.value,
            }),
          );
      }
      if (needs.length === 0) return overview;
      const storedAcknowledgements = yield* acknowledgements.list;
      const { needsYou, dismissedNeeds } = partitionNeeds(
        needs,
        storedAcknowledgements,
        overview.projects,
      );
      const visible = [...overview.needsYou, ...needsYou];
      yield* Effect.logDebug("Refreshed worker attention", {
        workers: [...unresponsive.keys()],
        attempts: silent.length,
        backgroundWaits: needs.filter((need) => need._tag === "BackgroundWaitNeed").length,
        dismissed: dismissedNeeds.length,
        quotaRefusals: needs.filter((need) => need._tag === "WorkerQuotaNeed").length,
        preflightFailures: needs.filter((need) => need._tag === "WorkerPreflightNeed").length,
        gatewayUpgrades: needs.filter((need) => need._tag === "WorkerGatewayNeed").length,
        paused: needs.filter((need) => need._tag === "WorkerPausedNeed").length,
      });
      return ReadyOverview.make({
        ...overview,
        projects: projectAttention(overview.projects, visible),
        needsYou: visible,
        dismissedNeeds: [...overview.dismissedNeeds, ...dismissedNeeds],
      });
    });
  });
