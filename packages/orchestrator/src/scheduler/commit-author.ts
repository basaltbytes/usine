import type { AttemptId } from "@usine/core/attempt";
import { AgentFailure, InfraFailure } from "@usine/core/attempt/failure";
import type { WorkerName } from "@usine/core/worker";
import { retryReattachment } from "@usine/executor";
import { type GitHubError, type GitHubIdentity, isRefusal } from "@usine/github/identity";
import { type DateTime, Effect, Option } from "effect";

/** Returns the Attempt's failure for an unreadable writer account. A refusal isn't retried. */
const writerAccountFailure = (error: GitHubError) => {
  const message = `Can't read the GitHub account that authors the attempt's commits: ${error.message}`;
  return isRefusal(error)
    ? AgentFailure.make({ message })
    : InfraFailure.make({ message, cause: error });
};

/**
 * Returns the account of `writer`, which authors every Attempt's commits: the App's bot account, or
 * the operator's account with a personal identity. If the Attempt reattaches, a failed read is
 * retried until `reattachDeadline`, unless GitHub refuses it.
 */
export const commitAuthorOf = Effect.fn("WorkerScheduler.commitAuthor")(function* (
  { writer }: Pick<GitHubIdentity["Service"], "writer">,
  attempt: { readonly attemptId: AttemptId; readonly worker: WorkerName },
  reattachDeadline: Option.Option<DateTime.Utc>,
) {
  yield* Effect.annotateCurrentSpan({ ...attempt, reattach: Option.isSome(reattachDeadline) });
  const read = Option.match(reattachDeadline, {
    onNone: () => writer,
    onSome: (deadline) =>
      writer.pipe(
        retryReattachment({ ...attempt, deadline }, (error: GitHubError) => !isRefusal(error)),
      ),
  });
  return yield* read.pipe(
    Effect.tapError((error) =>
      Effect.logWarning(
        isRefusal(error)
          ? "Could not read the GitHub writer account, which authors the Attempt's commits; the Attempt fails without an automatic retry"
          : "Could not read the GitHub writer account, which authors the Attempt's commits; the Attempt fails with an infrastructure failure, which is retried",
        { ...attempt, errorTag: error._tag, message: error.message },
      ),
    ),
    Effect.mapBoth({ onFailure: writerAccountFailure, onSuccess: ({ account }) => account }),
  );
});
