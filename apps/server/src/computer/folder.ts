import { ComputerId } from "@usine/core/computer";
import { jsonKey } from "@usine/core/json-key";
import { directoryName } from "@usine/executor/supervisor";
import { Effect, FileSystem, Option, Path, Schedule, Schema, Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import type { ServerOrigin } from "../deployment.ts";
import { holdFileLock } from "../file-lock.ts";
import { HASH, idFileBeside, LINK_LOCK, retireEarlierFolder } from "./earlier-folder.ts";
import { ComputerStartError } from "./errors.ts";

/** The file beside the default data folders that a link holds while it selects its folder. */
const START_LOCK = "start.lock";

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
 * Runs `select` while no other link selects a folder in `folders`. What `select` holds stays held
 * until the scope of the caller closes.
 */
const whileStarting = <A, E, R>(folders: string, select: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.scope, (scope) =>
    holdStart(folders).pipe(Effect.andThen(Scope.provide(select, scope)), Effect.scoped),
  );

/**
 * Returns the default data folders of earlier versions in `folders` that `root` is, or is in. `root`
 * need not exist. Its path can go through such a folder and leave it again by a symbolic link, so
 * this resolves each folder on the path.
 */
const earlierFoldersOf = Effect.fn("Computer.earlierFoldersOf")(function* (
  folders: string,
  root: string,
) {
  yield* Effect.annotateCurrentSpan({ folders, data: root });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(root), { recursive: true, mode: 0o700 });
  const earlier = new Set<string>();
  if (!(yield* fs.exists(folders))) return earlier;
  const within = yield* fs.realPath(folders);
  for (let folder = root; ; folder = path.dirname(folder)) {
    const resolved = yield* fs.realPath(folder).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );
    if (Option.isSome(resolved)) {
      const place = path.join(resolved.value, path.relative(folder, root));
      const [name = ""] = path.relative(within, place).split(path.sep);
      if (HASH.test(name)) earlier.add(path.join(folders, name));
    }
    if (folder === path.dirname(folder)) return earlier;
  }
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
    const id = yield* earlierFoldersOf(folders, root).pipe(
      Effect.flatMap((earlier) => {
        const select = holdFolder(root).pipe(
          Effect.andThen(
            Effect.forEach(earlier, (shared) => retireEarlierFolder(shared, { remove: false })),
          ),
          Effect.andThen(idIn(path.join(root, "id"))),
        );
        return earlier.size > 0 ? whileStarting(folders, select) : select;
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

  const shared = path.join(folders, directoryName(origin));
  const select = Effect.gen(function* () {
    yield* retireEarlierFolder(shared, { remove: true });
    const id = yield* idIn(idFileBeside(shared));
    const root = yield* holdFreeFolder(path.join(folders, directoryName(jsonKey([origin, id]))));
    return { root, id };
  });
  const selected = yield* fs.makeDirectory(folders, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(whileStarting(folders, select)),
    Effect.mapError((error) => unusable(folders, error)),
  );
  yield* Effect.annotateCurrentSpan({ data: selected.root });
  return selected;
});
