import { catalog } from "@usine/agents/harness";
import {
  type CheckoutOrigin,
  repositoryTrust,
  repositoryTrustFields,
  type RepositoryTrustMode,
} from "@usine/core/attempt/trust";
import type { ItemProjectionReader } from "@usine/engine/item-projection";
import type { StepExecution } from "@usine/engine/step-executor";
import type { StreamCatalog } from "@usine/config/stream";
import { Effect, Option, Result, type Schema } from "effect";
import type { TriggerSources } from "../plugins/supervisor.ts";
import { DEFAULT_BRANCH_REVISION } from "../trigger-submission.ts";

/**
 * Returns the decision whether an Attempt loads the configuration of the repository that it checks
 * out, for the setting `mode`. A run about a pull request has the origin of that pull request, also
 * when it checks out the default branch: its agent can fetch the pull request's commit into the
 * checkout, and the harness then reads the configuration of that commit. For an item of a stream
 * without pull requests, the default branch is the repository's own, and another revision has the
 * origin `unknown`. An item that can't be read, or whose stream isn't registered, is `unknown`.
 * The decision names the Attempt's harness if it loads the configuration whatever the decision.
 */
export const repositoryTrustFor = (
  projections: Pick<ItemProjectionReader["Service"], "get">,
  sources: Pick<TriggerSources["Service"], "pullRequest">,
  streams: Pick<StreamCatalog["Service"], "get">,
) => {
  const originOf = Effect.fn("WorkerScheduler.checkoutOrigin")(function* ({
    attempt,
    event,
    itemKey,
    revision,
  }: StepExecution) {
    const fields = { attemptId: attempt.id, itemKey };
    yield* Effect.annotateCurrentSpan(fields);
    const read = yield* Effect.result(projections.get(itemKey));
    // An item that can't be read could be a fork's pull request.
    if (Result.isFailure(read)) {
      yield* Effect.logWarning("Could not read the item whose commit the Attempt checks out", {
        ...fields,
        error: read.failure,
      });
      return "unknown";
    }
    const other: CheckoutOrigin = revision === DEFAULT_BRANCH_REVISION ? "repository" : "unknown";
    if (Option.isNone(read.success)) return other;
    const { source, stream, payload } = read.success.value;
    const descriptor = streams.get(stream);
    if (Option.isNone(descriptor)) return "unknown";
    if (!descriptor.value.pullRequest) return other;
    // The stored item can have the origin that the payload of an older Event lacks. A source that
    // reads nothing, such as one whose plugin isn't running, leaves the origin `unknown`.
    const origins = [event.payload, payload].flatMap((from: Schema.Json) =>
      Option.toArray(sources.pullRequest(source, stream, from)).map(({ origin }) => origin),
    );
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
    const { harness } = execution.agent.brain;
    const ignoredBy = Option.exists(
      catalog.get(harness),
      ({ ignoresRepositoryTrust }) => ignoresRepositoryTrust,
    )
      ? Option.some(harness)
      : Option.none();
    const trust = repositoryTrust(mode, origin, ignoredBy);
    yield* Effect.logInfo(
      trust._tag === "Trusted"
        ? "The Attempt's checkout is trusted"
        : Option.isSome(trust.loadedBy)
          ? "The harness loads the repository's configuration from a checkout that isn't trusted"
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
