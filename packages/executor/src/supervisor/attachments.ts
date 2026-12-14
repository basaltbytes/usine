import {
  attachmentDirectory,
  attachmentPath,
  type SeatRequest,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import { Effect, type FileSystem } from "effect";

/** Runs under the conversation lock, after the workspace has passed confinement checks. */
export const stageAttachments = Effect.fn("Supervisor.stageAttachments")(
  function* (
    fs: FileSystem.FileSystem,
    cwd: string,
    { conversation, attachments = [] }: SeatRequest,
  ) {
    yield* Effect.annotateCurrentSpan({ conversation, files: attachments.length });
    const directory = attachmentDirectory(cwd);
    const clear = fs.remove(directory, { recursive: true, force: true });
    // A crash can leave a previous turn's files in the persisted workspace.
    yield* clear;
    if (attachments.length === 0) return;
    yield* Effect.addFinalizer(() =>
      clear.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove supervisor attachments", {
            conversation,
            message: error.message,
          }),
        ),
      ),
    );
    yield* fs.makeDirectory(directory);
    for (const { reference, data } of attachments)
      yield* fs.writeFile(attachmentPath(cwd, reference), data, { flag: "wx" });
    yield* Effect.logInfo("Staged supervisor attachments", {
      conversation,
      files: attachments.length,
    });
  },
  Effect.mapError((error) =>
    SupervisorUnavailable.make({
      message: `Can't stage the supervisor's files: ${error.message}`,
    }),
  ),
);
