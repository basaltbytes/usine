// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's FileSystem can't remove a folder only when it is empty.
import { rmdir } from "node:fs/promises";
import { ComputerId } from "@usine/core/computer";
import { Effect, FileSystem, Path, type PlatformError, Schema } from "effect";
import { ComputerStartError } from "./errors.ts";

/** The file in a data folder that a running link holds. Earlier versions didn't make it. */
export const LINK_LOCK = "link.lock";

/**
 * The name of a folder for an identity, as `directoryName` makes it. The default data folder of
 * earlier versions has the one of the instance's address.
 */
export const HASH = /^[0-9a-f]{64}$/u;

/** The file beside the earlier folder `shared` that has the ID of this computer. */
export const idFileBeside = (shared: string) => `${shared}.id`;

const retiredFileBeside = (shared: string) => `${shared}.retired`;

const ComputerIdFromText = Schema.Trim.pipe(Schema.decodeTo(ComputerId));

/** Returns the computer's ID in `file`. */
export const readId = Effect.fn("Computer.readId")(function* (file: string) {
  yield* Effect.annotateCurrentSpan({ file });
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(file);
  return yield* Schema.decodeEffect(ComputerIdFromText)(text);
});

/** Returns the type of what is at `path` itself: a symbolic link without its target has one too. */
const typeAt = Effect.fn("Computer.typeAt")(function* (path: string) {
  yield* Effect.annotateCurrentSpan({ path });
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(
    Effect.map(({ type }) => type),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("Missing" as const)),
  );
});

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

/** Whether a link has used `directory`, or a folder in it, as its data folder. */
const hasLinkLock = (
  directory: string,
): Effect.Effect<boolean, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* fs.readDirectoryEntries(directory);
    if (entries.some(({ name }) => name === LINK_LOCK)) return true;
    for (const { name, type } of entries)
      if (type === "Directory" && (yield* hasLinkLock(path.join(directory, name)))) return true;
    return false;
  });

/**
 * Copies the ID out of `shared`, the default data folder that all links to one address had in
 * earlier versions, so that this computer stays the same one on the instance. Fails, and changes
 * nothing, when an ID may be there but can't be read, as when a symbolic link has lost its target.
 * Run it while holding the start lock.
 */
export const keepEarlierId = Effect.fn("Computer.keepEarlierId")(
  function* (shared: string) {
    const file = idFileBeside(shared);
    yield* Effect.annotateCurrentSpan({ data: shared, file });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (yield* fs.exists(retiredFileBeside(shared))) return;
    const folder = yield* typeAt(shared);
    if (folder === "Missing") return;
    const earlier = path.join(shared, "id");
    const own = yield* typeAt(file);
    if (own !== "Missing") {
      yield* Effect.logInfo("Ignored the earlier data folder's ID: this computer has one", {
        file,
        ignored: earlier,
      });
      return;
    }
    // Fails for a symbolic link without its target, which `typeAt(earlier)` would take for no ID.
    yield* fs.stat(shared);
    if (yield* fs.exists(path.join(shared, LINK_LOCK))) {
      yield* Effect.logInfo("Left the ID of a link that used the earlier data folder with --data", {
        data: shared,
      });
      return;
    }
    const entry = yield* typeAt(earlier);
    if (entry === "Missing") return;
    const id = yield* readId(earlier);
    // `shared` can be on another file system, and a start that ends here must leave no half ID.
    const written = `${file}.new`;
    yield* fs.writeFileString(written, `${id}\n`);
    yield* fs.rename(written, file);
    yield* Effect.logInfo("Kept the ID of this computer from its earlier data folder", {
      file,
      data: shared,
    });
  },
  (keep, shared) =>
    Effect.mapError(keep, ({ message }) =>
      ComputerStartError.make({
        message: `can't get this computer's ID from its earlier data folder ${shared}: ${message}. Make the file \`id\` there readable, or set an ID with --id.`,
      }),
    ),
);

/** Removes what earlier versions made in `shared`, unless a link has used a folder in it. */
const removeShared = Effect.fn("Computer.removeSharedFolder")(function* (shared: string) {
  yield* Effect.annotateCurrentSpan({ data: shared });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* hasLinkLock(shared)) {
    yield* Effect.logInfo("Left the earlier data folder, which a link used with --data", {
      data: shared,
    });
    return;
  }
  const id = path.join(shared, "id");
  const entry = yield* typeAt(id);
  // A symbolic link here is the member's own.
  if (entry === "File") yield* fs.remove(id);
  yield* removeMade(shared, MADE);
});

/**
 * Ends the use of `shared`, whose ID `keepEarlierId` has kept. With `remove`, also removes what
 * earlier versions made there. It runs once for each address, so nothing that is there later is
 * removed. After a failure, which it logs, the next start tries again. Run it while holding the
 * start lock.
 */
export const retireEarlierFolder = Effect.fn("Computer.retireEarlierFolder")(
  function* (shared: string, { remove }: { readonly remove: boolean }) {
    yield* Effect.annotateCurrentSpan({ data: shared, remove });
    const fs = yield* FileSystem.FileSystem;
    const retired = retiredFileBeside(shared);
    if (yield* fs.exists(retired)) return;
    const folder = yield* typeAt(shared);
    if (folder === "Directory") {
      if (remove) yield* removeShared(shared);
    } else if (folder !== "Missing") {
      yield* Effect.logInfo("Left the earlier data folder, which is a symbolic link", {
        data: shared,
      });
      // The target can be an empty mount point for now, with the ID on the disk that belongs there.
      const id = yield* typeAt(idFileBeside(shared));
      if (id === "Missing") return;
    }
    yield* fs.writeFileString(retired, "");
  },
  (retire, shared) =>
    Effect.catch(retire, (error) =>
      Effect.logWarning("Could not retire the data folder of an earlier version", {
        data: shared,
        errorTag: error._tag,
        reason: error.message,
      }),
    ),
);
