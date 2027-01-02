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
 * out, for the setting `mode`. The default branch is the repository's own, whatever started the
 * run. Any other revision needs its item's source to say where it comes from: a source that reads
 * nothing leaves the origin `unknown`.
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
    if (revision === DEFAULT_BRANCH_REVISION) return "repository";
    const item = yield* projections.get(itemKey).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not read the item whose commit the Attempt checks out", {
          ...fields,
          error,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(item)) return "unknown";
    const { source, stream, payload } = item.value;
    const originIn = (from: Schema.Json): CheckoutOrigin =>
      Option.match(sources.pullRequest(source, stream, from), {
        onNone: () => "unknown",
        onSome: ({ origin }) => origin,
      });
    const started = originIn(event.payload);
    // The stored item can have the origin that the payload of an older Event lacks.
    return started === "unknown" ? originIn(payload) : started;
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
