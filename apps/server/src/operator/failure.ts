import { OperatorHttpError } from "@usine/api/operator";
import { Operator, type OperatorError } from "@usine/orchestrator/operator";
import { DateTime, Effect, Option, type Schema } from "effect";

/** Returns the response that the operator API answers for `error`. */
export const operatorFailure = (error: OperatorError) => {
  const message = (() => {
    switch (error._tag) {
      case "AccessDenied":
        return "You do not have permission for this operation.";
      case "RunNotFoundError":
        return `Run ${error.runId} was not found.`;
      case "RunOperationRejectedError":
        if (error.operation === "resolveFailure")
          return "This failure is no longer the current one. Refresh the run, then mark it resolved.";
        if (error.operation === "applyCiLabels")
          return "This failure is no longer the current CI failure. Refresh the run before you apply the CI labels.";
        if (error.operation === "pickOutcome")
          return "This failure no longer offers that outcome. Refresh the run before you pick an outcome.";
        if (error.operation === "runAgain")
          return `Run ${error.runId} is ${error.state.toLowerCase()}. Only a succeeded or canceled run can run again.`;
        return `Cannot ${error.operation} run ${error.runId} while it is ${error.state.toLowerCase()}.`;
      case "PluginNotFoundError":
        return `No plugin of this instance is named ${error.plugin}.`;
      case "CycleBudgetResetRejectedError":
        return `Cycle budget ask ${error.askId} is no longer open.`;
      case "TranscriptAttemptNotFoundError":
        return `Attempt ${error.attemptId} does not belong to run ${error.runId}.`;
      case "StepOutputNotFoundError":
        return `Run ${error.runId} has no output named "${error.output}".`;
      case "StepOutputPrunedError":
        return `The content of output "${error.output}" was removed on ${DateTime.formatIsoDate(error.prunedAt)}, after its item closed, by settings.output_retention_days.`;
      case "LeftoversDiscardRejectedError":
        // No running Attempt: the Worker is back in usine.yaml, or its last Attempt is ending.
        if (error.running === 0)
          return `Could not discard the leftovers on worker "${error.worker}": it is in usine.yaml, or an attempt on it is ending.`;
        return `${error.running} ${error.running === 1 ? "attempt is" : "attempts are"} still running on worker "${error.worker}". Discard its leftovers after they end.`;
      case "MergeRefusedError":
        return error.message;
      case "GitHubMergeRefusedError":
        return `GitHub refused the merge: ${error.message}`;
      case "CiNotPassedError":
      case "OutcomeLabelsRefusedError":
      case "WorkerPreflightRejectedError":
      case "BackendUnavailableError":
      case "RunRetryBlockedError":
      case "RunInterventionRejectedError":
      case "RosterAgentNotFoundError":
      case "LoopNotFoundError":
        return error.message;
      case "BoardProjectNotFoundError":
      case "BoardItemNotFoundError":
      case "BoardLaneNotFoundError":
      case "BoardLaneReadOnlyError":
      case "GitHubItemNotFoundError":
        return error.message;
      case "InstallationDiscoveryError":
      case "AppPermissionError":
      case "GitHubTokenUnavailableError":
        return error.message;
      case "GitHubApiError":
      case "InvalidGitHubResponseError":
        return error.message;
      case "GitHubRateLimitError":
        return error.message;
      case "ConfigurationStoreError":
        return `Configuration store error: could not ${error.operation}.`;
      case "EnginePersistenceError":
        return `Runtime store error: could not ${error.operation}.`;
      case "AttemptCancellationError":
        return `Attempt ${error.attemptId} could not be canceled.`;
      case "WalkthroughStampMismatchError":
        return Option.match(error.commit, {
          onNone: () =>
            `The content of output "${error.output}" of run ${error.runId} names no commit, so review marks can't be saved on it.`,
          onSome: (commit) =>
            `These review marks are for commit ${error.stamp}, but the walkthrough in output "${error.output}" of run ${error.runId} is pinned to ${commit}.`,
        });
      case "WalkthroughReviewStoreError":
        return `Walkthrough review store error: could not ${error.operation}.`;
    }
  })();
  return OperatorHttpError.make({ error: error._tag, message });
};

/** Runs `use` on the Operator and maps its failure to the response that the handlers return. */
export const fromOperator = <A>(
  use: (operator: Operator["Service"]) => Effect.Effect<A, OperatorError>,
) => Effect.flatMap(Operator, use).pipe(Effect.mapError(operatorFailure));

/** Maps a failure to decode part of a request to the response that the handlers return. */
export const invalidRequest = <A>(decoded: Effect.Effect<A, Schema.SchemaError>) =>
  decoded.pipe(
    Effect.mapError((error) =>
      OperatorHttpError.make({
        error: "SchemaError",
        message: `Invalid request: ${error.message}`,
      }),
    ),
  );
