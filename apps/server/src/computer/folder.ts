import { ComputerId } from "@usine/core/computer";
import { jsonKey } from "@usine/core/json-key";
import { directoryName } from "@usine/executor/supervisor";
import { Effect, FileSystem, Option, Path, Schedule, Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import type { ServerOrigin } from "../deployment.ts";
import { holdFileLock } from "../file-lock.ts";
import {
  HASH,
  idFileBeside,
  keepEarlierId,
  LINK_LOCK,
  readId,
  retireEarlierFolder,
} from "./earlier-folder.ts";
import { ComputerStartError } from "./errors.ts";

/** The file beside the default data folders that a link holds while it selects its folder. */
const START_LOCK = "start.lock";

/** The folder in a home folder that has the default data folders. */
const COMPUTER = [".usine", "computer"] as const;

/** Returns the ID in `file`, or writes a new one there. */
const storedId = Effect.fn("Computer.id")(function* (file: string) {
  yield* Effect.annotateCurrentSpan({ file });
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(file)) return yield* readId(file);
  const random = yield* SecureRandom.SecureRandom;
  const uuid = yield* random.uuidV4();
  yield* fs.writeFileString(file, `${uuid}\n`);
  yield* Effect.logInfo("Created the ID of this computer", { computer: uuid });
  return ComputerId.make(uuid);
});

/** Creates the data folder `root` and holds it for the scope. */
const holdFolder = Effect.fn("Computer.holdFolder")(function* (root: string) {
  yield* Effect.annotateCurrentSpan({ data: root });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  yield* holdFileLock(path.join(root, LINK_LOCK));
});

/** Holds the start lock in `folders` for the scope, and waits a minute for another link's start. */
const holdStart = Effect.fn("Computer.holdStart")(function* (folders: string) {
  yield* Effect.annotateCurrentSpan({ folders });
  const path = yield* Path.Path;
  const hold = holdFileLock(path.join(folders, START_LOCK));
  yield* hold.pipe(
    Effect.catchTag("FileLockedError", () =>
      Effect.logInfo("Waiting for another link that selects its data folder", { folders }).pipe(
        Effect.andThen(
          hold.pipe(
            Effect.retry({
              while: ({ _tag }) => _tag === "FileLockedError",
              schedule: Schedule.spaced("100 millis"),
              times: 600,
            }),
          ),
        ),
      ),
    ),
    Effect.catchTag("FileLockedError", () =>
      Effect.logInfo("Gave up waiting for another link that selects its data folder", {
        folders,
      }).pipe(
        Effect.andThen(
          ComputerStartError.make({
            message: "another usine computer is still starting. Try again when it has started.",
          }),
        ),
      ),
    ),
  );
});

/**
 * Runs `select` while no other link selects a folder in one of `parents`. What `select` holds stays
 * held until the scope of the caller closes.
 */
const whileStarting = <A, E, R>(parents: ReadonlyArray<string>, select: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.scope, (scope) =>
    Effect.forEach(parents, holdStart, { discard: true }).pipe(
      Effect.andThen(Scope.provide(select, scope)),
      Effect.scoped,
    ),
  );

/** Returns `folder` and each folder that it is in. */
const withParents = (path: Path.Path, folder: string): ReadonlyArray<string> => {
  const parent = path.dirname(folder);
  return parent === folder ? [folder] : [folder, ...withParents(path, parent)];
};

/**
 * Returns the default data folders of earlier versions that `root` is, or is in, under `home` or the
 * home folder of another link. `root` need not exist. Its path can go through such a folder and
 * leave it again by a symbolic link, so this resolves each folder on the path.
 */
const earlierFoldersOf = Effect.fn("Computer.earlierFoldersOf")(function* (
  home: string,
  root: string,
) {
  yield* Effect.annotateCurrentSpan({ home, data: root });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realPath = (folder: string) =>
    fs.realPath(folder).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );
  yield* fs.makeDirectory(path.dirname(root), { recursive: true, mode: 0o700 });
  const own = yield* realPath(path.join(home, ...COMPUTER));
  const places = new Set<string>();
  for (const folder of withParents(path, root)) {
    places.add(folder);
    const resolved = yield* realPath(folder);
    if (Option.isSome(resolved))
      for (const place of withParents(path, path.join(resolved.value, path.relative(folder, root))))
        places.add(place);
  }
  const earlier = new Set<string>();
  for (const place of places) {
    if (!HASH.test(path.basename(place))) continue;
    const folders = yield* realPath(path.dirname(place));
    if (Option.isNone(folders)) continue;
    // A home folder can have a symbolic link to `folders`, which then has another name.
    const selects =
      path.dirname(place).endsWith(path.join(path.sep, ...COMPUTER)) ||
      Option.contains(own, folders.value) ||
      (yield* fs.exists(path.join(folders.value, START_LOCK)));
    if (selects) earlier.add(path.join(folders.value, path.basename(place)));
  }
  return earlier;
});

/** Holds the first of `root`, `root-2`, `root-3`, and so on that no running link has. */
const holdFreeFolder = Effect.fn("Computer.holdFreeFolder")(function* (root: string) {
  yield* Effect.annotateCurrentSpan({ data: root });
  for (let place = 1; ; place += 1) {
    const folder = place === 1 ? root : `${root}-${place}`;
    const held = yield* holdFolder(folder).pipe(
      Effect.as(true),
      Effect.catchTag("FileLockedError", () =>
        Effect.logInfo(
          "Another link with this computer's ID has the data folder; trying the next",
          {
            data: folder,
          },
        ).pipe(Effect.as(false)),
      ),
    );
    if (held) return folder;
  }
});

/**
 * Keeps the ID in the earlier folder `shared` for a link that has another ID. Returns whether that
 * is done; if not, a later start tries again.
 */
const tryKeepEarlierId = (shared: string) =>
  keepEarlierId(shared).pipe(
    Effect.as(true),
    Effect.catchTag("ComputerStartError", ({ message }) =>
      Effect.logWarning("Left the earlier data folder for a later start", {
        data: shared,
        reason: message,
      }).pipe(Effect.as(false)),
    ),
  );

/** Retires the earlier folder `shared` with its files, since a link has it, or a folder in it. */
const leaveEarlierFolder = Effect.fn("Computer.leaveEarlierFolder")(function* (shared: string) {
  yield* Effect.annotateCurrentSpan({ data: shared });
  if (yield* tryKeepEarlierId(shared)) yield* retireEarlierFolder(shared, { remove: false });
});

/** What selects the data folder of a link. */
export interface DataFolderOptions {
  /** The home folder of the member. */
  readonly home: string;
  readonly origin: ServerOrigin;
  /** `None` is the ID that is stored on this computer, which is created once. */
  readonly id: Option.Option<ComputerId>;
  /** The folder that the member named; `None` is one of the link's own under `home`. */
  readonly data: Option.Option<string>;
}

/**
 * Returns the ID of this computer and the data folder of its link, which no other link gets until
 * the scope closes. The default folder is named after the instance's address and the ID. Two members
 * can have one ID on an instance, so a second link with both gets a numbered folder beside the
 * first. Fails when another running link has the folder that the member named.
 */
export const holdDataFolder = Effect.fn("Computer.holdDataFolder")(function* ({
  home,
  origin,
  id: given,
  data,
}: DataFolderOptions) {
  yield* Effect.annotateCurrentSpan({ origin, named: Option.isSome(data) });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const idIn = (file: string) =>
    Option.match(given, { onNone: () => storedId(file), onSome: Effect.succeed });
  const unusable = (root: string, { message }: { readonly message: string }) =>
    ComputerStartError.make({ message: `Can't use the data folder ${root}: ${message}` });

  if (Option.isSome(data)) {
    const root = path.resolve(data.value);
    yield* Effect.annotateCurrentSpan({ data: root });
    const id = yield* earlierFoldersOf(home, root).pipe(
      Effect.flatMap((earlier) => {
        const select = holdFolder(root).pipe(
          Effect.andThen(idIn(path.join(root, "id"))),
          Effect.tap(Effect.forEach(earlier, leaveEarlierFolder)),
        );
        // In one order, so that two links never wait for each other.
        const parents = [...new Set(Array.from(earlier, path.dirname))].sort();
        return whileStarting(parents, select);
      }),
      Effect.tapErrorTag("FileLockedError", () =>
        Effect.logWarning("Another running link has the data folder", { data: root }),
      ),
      Effect.mapError((error) =>
        error._tag === "FileLockedError"
          ? ComputerStartError.make({
              message: `Another running usine computer already uses the data folder ${root}. Stop it, or choose another folder with --data.`,
            })
          : unusable(root, error),
      ),
    );
    return { root, id };
  }

  const folders = path.join(home, ...COMPUTER);
  const shared = path.join(folders, directoryName(origin));
  const select = Effect.gen(function* () {
    const kept = yield* Option.match(given, {
      onNone: () => Effect.as(keepEarlierId(shared), true),
      onSome: () => tryKeepEarlierId(shared),
    });
    const id = yield* idIn(idFileBeside(shared));
    const root = yield* holdFreeFolder(path.join(folders, directoryName(jsonKey([origin, id]))));
    // Last, so that a start that fails has removed nothing.
    if (kept) yield* retireEarlierFolder(shared, { remove: true });
    return { root, id };
  });
  const selected = yield* fs.makeDirectory(folders, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(whileStarting([folders], select)),
    Effect.mapError((error) => unusable(folders, error)),
  );
  yield* Effect.annotateCurrentSpan({ data: selected.root });
  return selected;
});
