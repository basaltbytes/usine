import { ComputerId } from "@usine/core/computer";
import { jsonKey } from "@usine/core/json-key";
import { directoryName } from "@usine/executor/supervisor";
import { Effect, FileSystem, Option, Path, Schedule, Schema, Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import type { ServerOrigin } from "../deployment.ts";
import { holdFileLock } from "../file-lock.ts";
import { ComputerStartError } from "./errors.ts";

/** The file in a data folder that a running link holds. Earlier versions didn't make it. */
const LOCK = "link.lock";

/** The file beside the default data folders that a link holds while it selects its folder. */
const START_LOCK = "start.lock";

/** Whether earlier versions made `entry` of a data folder. */
const isEarlierEntry = (entry: string) =>
  ["id", "sources", "conversations", "harnesses"].includes(entry) || entry.startsWith("binaries-");

const ComputerIdFromText = Schema.Trim.pipe(Schema.decodeTo(ComputerId));

/** Returns the ID in `file`, or writes a new one there. */
const storedId = Effect.fn("Computer.id")(function* (file: string) {
  yield* Effect.annotateCurrentSpan({ file });
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(file)) {
    const text = yield* fs.readFileString(file);
    return yield* Schema.decodeEffect(ComputerIdFromText)(text);
  }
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
  yield* holdFileLock(path.join(root, LOCK));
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
      ComputerStartError.make({
        message: "another usine computer is still starting. Try again when it has started.",
      }),
    ),
  );
});

/**
 * Runs `select` while no other link selects a folder in `folders`. What `select` holds stays held
 * until the scope of the caller closes.
 */
const whileStarting = <A, E, R>(folders: string, select: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.scope, (scope) =>
    holdStart(folders).pipe(Effect.andThen(Scope.provide(select, scope)), Effect.scoped),
  );

/** Whether the folder `root`, which need not exist, is in `folders` once links are resolved. */
const isIn = Effect.fn("Computer.isIn")(function* (folders: string, root: string) {
  yield* Effect.annotateCurrentSpan({ folders, data: root });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(root);
  const resolved = yield* fs.realPath(root).pipe(
    Effect.catchReason("PlatformError", "NotFound", () =>
      fs.makeDirectory(parent, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(fs.realPath(parent)),
        Effect.map((directory) => path.join(directory, path.basename(root))),
      ),
    ),
  );
  if (!(yield* fs.exists(folders))) return false;
  return resolved.startsWith(`${yield* fs.realPath(folders)}${path.sep}`);
});

/**
 * Whether `shared`, the folder that all links to one address had in earlier versions, has only been
 * used by those. A link that got it from `--data` left its lock file there, also when it ended.
 */
const isEarlierFolder = Effect.fn("Computer.isEarlierFolder")(function* (shared: string) {
  yield* Effect.annotateCurrentSpan({ data: shared });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(shared))) return false;
  if (!(yield* fs.exists(path.join(shared, LOCK)))) return true;
  yield* Effect.logInfo("Left a data folder that a link used with --data", { data: shared });
  return false;
});

/** Moves the ID out of `shared`, so that this computer stays the same one on the instance. */
const keepSharedId = Effect.fn("Computer.keepSharedId")(function* (shared: string, file: string) {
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
  yield* fs.rename(earlier, file);
  yield* Effect.logInfo("Kept the ID of this computer from its earlier data folder", {
    file,
    data: shared,
  });
});

/** Removes what earlier versions made in `shared`, and the folder if that empties it. */
const removeShared = Effect.fn("Computer.removeSharedFolder")(
  function* (shared: string) {
    yield* Effect.annotateCurrentSpan({ data: shared });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* fs.readDirectory(shared);
    const others = entries.filter((entry) => !isEarlierEntry(entry));
    for (const entry of entries.filter(isEarlierEntry))
      yield* fs.remove(path.join(shared, entry), { recursive: true, force: true });
    if (others.length > 0) {
      yield* Effect.logInfo("Kept files that usine didn't make in the earlier data folder", {
        data: shared,
        files: others.length,
      });
      return;
    }
    yield* fs.remove(shared, { recursive: true, force: true });
    yield* Effect.logInfo("Removed the data folder of an earlier version", { data: shared });
  },
  (removal, shared) =>
    Effect.catch(removal, (error) =>
      Effect.logWarning("Could not remove the data folder of an earlier version", {
        data: shared,
        errorTag: error._tag,
        reason: error.message,
      }),
    ),
);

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

  const folders = path.join(home, ".usine", "computer");

  if (Option.isSome(data)) {
    const root = path.resolve(data.value);
    yield* Effect.annotateCurrentSpan({ data: root });
    const hold = holdFolder(root).pipe(Effect.andThen(idIn(path.join(root, "id"))));
    const id = yield* isIn(folders, root).pipe(
      Effect.flatMap((inside) => (inside ? whileStarting(folders, hold) : hold)),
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

  const shared = path.join(folders, directoryName(origin));
  const idFile = `${shared}.id`;
  const select = Effect.gen(function* () {
    const earlier = yield* isEarlierFolder(shared);
    if (earlier) yield* keepSharedId(shared, idFile);
    const id = yield* idIn(idFile);
    const root = yield* holdFreeFolder(path.join(folders, directoryName(jsonKey([origin, id]))));
    if (earlier) yield* removeShared(shared);
    return { root, id };
  });
  const selected = yield* fs.makeDirectory(folders, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(whileStarting(folders, select)),
    Effect.mapError((error) => unusable(folders, error)),
  );
  yield* Effect.annotateCurrentSpan({ data: selected.root });
  return selected;
});
