import type { ContainerScratchMib } from "@usine/core/worker";
import { Effect, type FileSystem } from "effect";
import { attachmentDirectory, SupervisorUnavailable } from "./placement.ts";

const MIB = 1024 ** 2;

/** Counts persisted workspace files, excluding staged uploads and symbolic links. */
const workspaceBytes = Effect.fn("SupervisorWorkspace.bytes")(function* (
  fs: FileSystem.FileSystem,
  path: string,
) {
  if (!(yield* fs.exists(path))) return 0;
  const staged = attachmentDirectory(path);
  let bytes = 0;
  for (const entry of yield* fs.readDirectory(path, { recursive: true })) {
    const file = `${path}/${entry}`;
    if (file.startsWith(`${staged}/`)) continue;
    const info = yield* fs.lstat(file);
    if (info.type === "File") bytes += Number(info.size);
  }
  return bytes;
});

/**
 * Returns the bytes of the files that the orchestrator's own harness process wrote in the
 * conversation's working directory. Fails when they exceed `limitMib`, the instance's
 * `conversation_size_mib`, or can't be measured.
 */
export const checkWorkspaceSize = Effect.fn("SupervisorWorkspace.checkSize")(function* (
  fs: FileSystem.FileSystem,
  workspace: string,
  limitMib: ContainerScratchMib,
) {
  const bytes = yield* workspaceBytes(fs, workspace).pipe(
    Effect.mapError((error) =>
      SupervisorUnavailable.make({
        message: `Can't measure the conversation's saved sessions: ${error.message}`,
      }),
    ),
  );
  if (bytes <= limitMib * MIB) return bytes;
  yield* Effect.logWarning("A supervisor conversation's saved sessions exceed their limit", {
    workspace,
    bytes,
    limitMib,
  });
  return yield* SupervisorUnavailable.make({
    message: `The conversation's saved sessions use ${Math.ceil(bytes / MIB)} MiB, more than supervisor_limits.conversation_size_mib (${limitMib} MiB). Start a new conversation, or raise the limit and restart usine.`,
  });
});
