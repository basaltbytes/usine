import type { AgentSessionId } from "@usine/core/agent/session";
import { Effect, type FileSystem, Ref } from "effect";
import { type ConversationPaths, unavailableBecause } from "./commands.ts";
import { copyTree } from "./process.ts";

/**
 * The session files that the orchestrator's own harness process, such as Pi's, keeps in the
 * conversation's workspace, and their copies on the same filesystem.
 */
const locations = ({ root, workspace }: ConversationPaths) => ({
  files: `${workspace}/.usine`,
  /** A complete copy, to put back unless its turn was settled. It outlives a crash. */
  kept: `${root}/kept-sessions`,
  /** An incomplete or discarded copy, which no turn reads. */
  scratch: `${root}/kept-sessions.partial`,
});

/** Puts the kept copy, if there is one, in place of the files. */
const putBack = Effect.fn("SupervisorStorage.putBackSessionFiles")(function* (
  fs: FileSystem.FileSystem,
  conversation: AgentSessionId,
  paths: ConversationPaths,
) {
  yield* Effect.annotateCurrentSpan({ conversation });
  const { files, kept } = locations(paths);
  if (!(yield* fs.exists(kept))) return;
  yield* fs.remove(files, { recursive: true, force: true });
  yield* fs.rename(kept, files);
  yield* Effect.logInfo("Put back the sessions that a supervisor conversation had before a turn", {
    conversation,
  });
}, Effect.uninterruptible);

/**
 * Puts back the session files that an earlier turn started with, when a crash or a failure left
 * that turn unsettled. Fails when it can't, so that no turn reopens the files that it left.
 */
export const recoverSessionFiles = (
  fs: FileSystem.FileSystem,
  conversation: AgentSessionId,
  paths: ConversationPaths,
) =>
  putBack(fs, conversation, paths).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Supervisor turn refused: its saved sessions could not be put back", {
        conversation,
        message: error.message,
      }),
    ),
    Effect.mapError(unavailableBecause("put back the conversation's saved sessions")),
  );

/**
 * Copies the conversation's session files. `settle` discards the copy, and `restore` puts it back in
 * place of the files that the turn wrote. When `restore` fails, it logs the failure and leaves the
 * copy to `recoverSessionFiles`. Otherwise, the end of the scope discards a copy that is left.
 */
export const keepSessionFiles = Effect.fn("SupervisorStorage.keepSessionFiles")(function* (
  fs: FileSystem.FileSystem,
  conversation: AgentSessionId,
  paths: ConversationPaths,
) {
  yield* Effect.annotateCurrentSpan({ conversation });
  const { files, kept, scratch } = locations(paths);
  const action = "copy the conversation's saved sessions";
  const removeScratch = fs.remove(scratch, { recursive: true, force: true });
  const unrestored = yield* Ref.make(false);
  // The rename discards the whole copy at once: a crash never leaves a part of it to put back.
  const settle = Effect.gen(function* () {
    if (yield* fs.exists(kept)) yield* fs.rename(kept, scratch);
    yield* removeScratch.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the copy of a supervisor conversation's sessions", {
          conversation,
          message: error.message,
        }),
      ),
    );
  }).pipe(Effect.uninterruptible);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (yield* Ref.get(unrestored)) return;
      yield* settle;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "Could not discard the copy of a supervisor conversation's sessions; the next turn puts it back",
          { conversation, message: error.message },
        ),
      ),
    ),
  );
  yield* Effect.gen(function* () {
    yield* removeScratch;
    if (yield* fs.exists(files)) yield* copyTree(files, scratch, action);
    else yield* fs.makeDirectory(scratch);
    yield* fs.rename(scratch, kept);
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "PlatformError" ? unavailableBecause(action)(error) : error,
    ),
    // An interrupted copy would go on after its removal.
    Effect.uninterruptible,
  );
  return {
    settle: settle.pipe(
      Effect.mapError(unavailableBecause("discard the copy of the conversation's sessions")),
    ),
    restore: Ref.set(unrestored, true).pipe(
      Effect.andThen(putBack(fs, conversation, paths)),
      Effect.andThen(Ref.set(unrestored, false)),
      Effect.catch((error) =>
        Effect.logError(
          "Could not put back the sessions of a supervisor conversation; its next turn tries again",
          { conversation, message: error.message },
        ),
      ),
    ),
  };
});
