import {
  type CheckoutOrigin,
  repositoryTrust,
  repositoryTrustFields,
  type RepositoryTrustMode,
} from "@usine/core/attempt/trust";
import type { ItemProjectionReader } from "@usine/engine/item-projection";
import type { StepExecution } from "@usine/engine/step-executor";
import { Effect, Option, type Schema } from "effect";
import type { TriggerSources } from "../plugins/supervisor.ts";
import { DEFAULT_BRANCH_REVISION } from "../trigger-submission.ts";

/**
 * Returns the decision whether an Attempt loads the configuration of the repository that it checks
 * out, for the setting `mode`. A run about a pull request has the origin of that pull request, also
 * when it checks out the default branch: its agent can fetch the pull request's commit into the
 * checkout, and the harness then reads the configuration of that commit. For any other item, the
 * default branch is the repository's own, and another revision has the origin `unknown`.
 */
export const repositoryTrustFor = (
  projections: Pick<ItemProjectionReader["Service"], "get">,
  sources: Pick<TriggerSources["Service"], "pullRequest">,
) => {
  const originOf = Effect.fn("WorkerScheduler.checkoutOrigin")(function* ({
    attempt,
    event,
    itemKey,
    revision,
  }: StepExecution) {
    const fields = { attemptId: attempt.id, itemKey };
    yield* Effect.annotateCurrentSpan(fields);
    const item = yield* projections.get(itemKey).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not read the item whose commit the Attempt checks out", {
          ...fields,
          error,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    const other: CheckoutOrigin = revision === DEFAULT_BRANCH_REVISION ? "repository" : "unknown";
    if (Option.isNone(item)) return other;
    const { source, stream, payload } = item.value;
    // The stored item can have the origin that the payload of an older Event lacks.
    const origins = [event.payload, payload].flatMap((from: Schema.Json) =>
      Option.toArray(sources.pullRequest(source, stream, from)).map(({ origin }) => origin),
    );
    if (origins.length === 0) return other;
    if (origins.includes("fork")) return "fork";
    return origins.includes("repository") ? "repository" : "unknown";
  });

  return Effect.fn("WorkerScheduler.repositoryTrust")(function* (
    execution: StepExecution,
    mode: RepositoryTrustMode,
  ) {
    const attemptId = execution.attempt.id;
    yield* Effect.annotateCurrentSpan({ attemptId, mode });
    const origin = yield* originOf(execution);
    const trust = repositoryTrust(mode, origin);
    yield* Effect.logInfo(
      trust._tag === "Trusted"
        ? "The Attempt's checkout is trusted"
        : "The repository's configuration isn't loaded",
      {
        attemptId,
        runId: execution.run.id,
        repository: execution.repository,
        revision: execution.revision,
        ...repositoryTrustFields(Option.some(trust)),
      },
    );
    return trust;
  });
};
