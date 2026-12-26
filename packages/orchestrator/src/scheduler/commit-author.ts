import type { AttemptId } from "@usine/core/attempt";
import { AgentFailure, InfraFailure } from "@usine/core/attempt/failure";
import type { WorkerName } from "@usine/core/worker";
import {
  type Reattachment,
  type ReattachmentLimitPassed,
  retryReattachment,
} from "@usine/executor";
import { type GitHubError, type GitHubIdentity, isRefusal } from "@usine/github/identity";
import { Effect, Option } from "effect";

const isRefused = (error: GitHubError | ReattachmentLimitPassed): boolean =>
  error._tag !== "ReattachmentLimitPassed" && isRefusal(error);

/** Returns the Attempt's failure for an unreadable writer account. A refusal isn't retried. */
const writerAccountFailure = (error: GitHubError | ReattachmentLimitPassed) => {
  const message = `Can't read the GitHub account that authors the attempt's commits: ${error.message}`;
  return isRefused(error)
    ? AgentFailure.make({ message })
    : InfraFailure.make({ message, cause: error });
};

/**
 * Returns the account of `writer`, which authors every Attempt's commits: the App's bot account, or
 * the operator's account with a personal identity. If the Attempt reattaches, a failed read is
 * retried as `reattachment` says, unless GitHub refuses it, and ends when its limit passes.
 */
export const commitAuthorOf = Effect.fn("WorkerScheduler.commitAuthor")(function* (
  { writer }: Pick<GitHubIdentity["Service"], "writer">,
  attempt: { readonly attemptId: AttemptId; readonly worker: WorkerName },
  reattachment: Option.Option<Reattachment>,
) {
  yield* Effect.annotateCurrentSpan({ ...attempt, reattach: Option.isSome(reattachment) });
  const read = Option.match(reattachment, {
    onNone: (): Effect.Effect<
      Effect.Success<typeof writer>,
      GitHubError | ReattachmentLimitPassed
    > => writer,
    onSome: (retried) =>
      writer.pipe(retryReattachment(retried, (error: GitHubError) => !isRefusal(error))),
  });
  return yield* read.pipe(
    Effect.tapError((error) =>
      Effect.logWarning(
        isRefused(error)
          ? "Could not read the GitHub writer account, which authors the Attempt's commits; the Attempt fails without an automatic retry"
          : "Could not read the GitHub writer account, which authors the Attempt's commits; the Attempt fails with an infrastructure failure, which is retried",
        { ...attempt, errorTag: error._tag, message: error.message },
      ),
    ),
    Effect.mapBoth({ onFailure: writerAccountFailure, onSuccess: ({ account }) => account }),
  );
});
