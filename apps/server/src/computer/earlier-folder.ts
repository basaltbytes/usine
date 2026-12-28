// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's FileSystem can't remove a folder only when it is empty.
import { rmdir } from "node:fs/promises";
import { Effect, FileSystem, Path, type PlatformError } from "effect";

/** The file in a data folder that a running link holds. Earlier versions didn't make it. */
export const LINK_LOCK = "link.lock";

/**
 * The name of a folder for an identity, as `directoryName` makes it. The default data folder of
 * earlier versions has the one of the instance's address.
 */
export const HASH = /^[0-9a-f]{64}$/u;

/** The file beside the earlier folder `shared` that has the ID of this computer. */
export const idFileBeside = (shared: string) => `${shared}.id`;

/** Folders that earlier versions made. With an empty `within`, everything in them is usine's. */
interface Made {
  readonly name: RegExp;
  readonly within: ReadonlyArray<Made>;
}

/** A source at a revision, or one whose download was cut off. */
const TREE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?(?:\.downloading-[0-9A-Za-z]{6})?$/u;

/** Launchers in `binaries-*` aren't here: a member's own folder can have such a name. */
const MADE: ReadonlyArray<Made> = [
  { name: /^sources$/u, within: [{ name: HASH, within: [{ name: TREE, within: [] }] }] },
  { name: /^conversations$/u, within: [{ name: HASH, within: [] }] },
  { name: /^harnesses$/u, within: [{ name: /^codex$/u, within: [] }] },
];

/** Removes `directory` unless it has entries, also ones that were added just now. */
const removeIfEmpty = Effect.fn("Computer.removeIfEmpty")(function* (directory: string) {
  yield* Effect.annotateCurrentSpan({ directory });
  yield* Effect.tryPromise({
    try: () => rmdir(directory),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  }).pipe(
    Effect.matchEffect({
      onSuccess: () => Effect.logInfo("Removed a folder of an earlier version", { directory }),
      onFailure: (reason) =>
        Effect.logInfo("Kept a folder of an earlier version, which has other files", {
          directory,
          reason,
        }),
    }),
  );
});

/** Removes the folders in `directory` that `made` describes, and `directory` if that empties it. */
const removeMade = (
  directory: string,
  made: ReadonlyArray<Made>,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const { name, type } of yield* fs.readDirectoryEntries(directory)) {
      const found = made.find((folder) => folder.name.test(name));
      // A symbolic link has another type, so nothing outside the folder is removed.
      if (found === undefined || type !== "Directory") continue;
      const child = path.join(directory, name);
      if (found.within.length > 0) yield* removeMade(child, found.within);
      else yield* fs.remove(child, { recursive: true, force: true });
    }
    yield* removeIfEmpty(directory);
  });

/** Removes what earlier versions made in `shared`. Returns whether that is done for good. */
const removeShared = Effect.fn("Computer.removeSharedFolder")(
  function* (shared: string) {
    yield* Effect.annotateCurrentSpan({ data: shared });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { type } = yield* fs.lstat(shared);
    if (type !== "Directory") {
      yield* Effect.logInfo("Left the earlier data folder, which is a symbolic link", {
        data: shared,
      });
      return true;
    }
    yield* fs.remove(path.join(shared, "id"), { force: true });
    yield* removeMade(shared, MADE);
    return true;
  },
  (removal, shared) =>
    Effect.catch(removal, (error) =>
      Effect.logWarning("Could not remove the data folder of an earlier version", {
        data: shared,
        errorTag: error._tag,
        reason: error.message,
      }).pipe(Effect.as(false)),
    ),
);

/** Copies the ID out of `shared`, so that this computer stays the same one on the instance. */
const keepSharedId = Effect.fn("Computer.keepSharedId")(function* (shared: string) {
  const file = idFileBeside(shared);
  yield* Effect.annotateCurrentSpan({ data: shared, file });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const earlier = path.join(shared, "id");
  if (!(yield* fs.exists(earlier))) return;
  if (yield* fs.exists(file)) {
    yield* Effect.logInfo("Ignored the ID in the earlier data folder: this computer has one", {
      file,
      ignored: earlier,
    });
    return;
  }
  // `shared` can be on another file system, and a start that ends here must leave no half ID.
  const written = `${file}.new`;
  const text = yield* fs.readFileString(earlier);
  yield* fs.writeFileString(written, text);
  yield* fs.rename(written, file);
  yield* Effect.logInfo("Kept the ID of this computer from its earlier data folder", {
    file,
    data: shared,
  });
});

/**
 * Ends the use of `shared`, the default data folder that all links to one address had in earlier
 * versions: keeps its ID, and with `remove` also removes what those versions made there. It runs
 * once for each address, so nothing that is there later is removed. A folder that a link got from
 * `--data` stays with its ID. Run it while holding the start lock.
 */
export const retireEarlierFolder = Effect.fn("Computer.retireEarlierFolder")(function* (
  shared: string,
  { remove }: { readonly remove: boolean },
) {
  yield* Effect.annotateCurrentSpan({ data: shared, remove });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const retired = `${shared}.retired`;
  if (yield* fs.exists(retired)) return;
  if (yield* fs.exists(path.join(shared, LINK_LOCK)))
    yield* Effect.logInfo("Left a data folder that a link used with --data", { data: shared });
  else {
    yield* keepSharedId(shared);
    if (remove && (yield* fs.exists(shared)) && !(yield* removeShared(shared))) return;
  }
  yield* fs.writeFileString(retired, "");
});
