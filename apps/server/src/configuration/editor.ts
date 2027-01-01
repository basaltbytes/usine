import { Config, Effect, FileSystem, Option } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ConfigCommandError } from "./command.ts";

/** The modification time of the file before the editor opens it, which any save replaces. */
const UNSAVED = 0;

/**
 * Opens `text` in the editor that `EDITOR` names, in a file with `extension`, and returns the text
 * of the file when the editor exits, and whether the operator saved it.
 */
export const editText = Effect.fn("Cli.editText")(function* (text: string, extension: string) {
  const editor = yield* Config.option(Config.String("EDITOR")).pipe(Effect.orDie);
  if (Option.isNone(editor) || editor.value.trim() === "")
    return yield* ConfigCommandError.make({
      message: "Set EDITOR to the editor command to use.",
    });
  const fs = yield* FileSystem.FileSystem;
  const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "usine-config-edit-" });
  const file = `${temporary}/entity.${extension}`;
  yield* fs.writeFileString(file, text);
  yield* fs.utimes(file, UNSAVED, UNSAVED);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exit = yield* spawner.exitCode(
    ChildProcess.make("sh", ["-c", `${editor.value} "$1"`, "usine-config-edit", file], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (Number(exit) !== 0)
    return yield* ConfigCommandError.make({
      message: `Editor exited with status ${exit}; no revision was written.`,
    });
  const { mtime } = yield* fs.stat(file);
  return {
    text: yield* fs.readFileString(file),
    saved: !Option.exists(mtime, (modified) => modified.getTime() === UNSAVED),
  };
});
