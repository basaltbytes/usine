import type { AgentSessionId } from "@usine/core/agent/session";
import { Effect, type FileSystem } from "effect";
import { type ConversationPaths, unavailableBecause } from "./commands.ts";
import { copyTree } from "./process.ts";

/**
 * Copies the session files that the orchestrator's own harness process, such as Pi's, keeps in the
 * conversation's workspace. `restore` puts the copy back in place of the files that the turn wrote,
 * and logs a failure instead of failing. The copy lasts as long as the scope.
 */
export const keepSessionFiles = Effect.fn("SupervisorStorage.keepSessionFiles")(function* (
  fs: FileSystem.FileSystem,
  conversation: AgentSessionId,
  paths: ConversationPaths,
) {
  yield* Effect.annotateCurrentSpan({ conversation });
  const files = `${paths.workspace}/.usine`;
  const copy = `${paths.root}/kept-sessions`;
  const removeCopy = fs.remove(copy, { recursive: true, force: true });
  const action = "copy the conversation's saved sessions";
  yield* Effect.addFinalizer(() =>
    removeCopy.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the copy of a supervisor conversation's sessions", {
          conversation,
          message: error.message,
        }),
      ),
    ),
  );
  // A crash can leave the copy of an earlier turn.
  yield* removeCopy.pipe(Effect.mapError(unavailableBecause(action)));
  const kept = yield* fs.exists(files).pipe(Effect.mapError(unavailableBecause(action)));
  // An interrupted copy would go on after its removal.
  if (kept) yield* copyTree(files, copy, action).pipe(Effect.uninterruptible);
  return {
    restore: fs.remove(files, { recursive: true, force: true }).pipe(
      Effect.andThen(kept ? fs.rename(copy, files) : Effect.void),
      Effect.andThen(
        Effect.logInfo("Put back the sessions that a supervisor conversation had before its turn", {
          conversation,
          kept,
        }),
      ),
      Effect.catch((error) =>
        Effect.logError("Could not put back the sessions of a supervisor conversation", {
          conversation,
          message: error.message,
        }),
      ),
      Effect.withSpan("SupervisorStorage.restoreSessionFiles", { attributes: { conversation } }),
    ),
  };
});
