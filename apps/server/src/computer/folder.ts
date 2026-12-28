import { ComputerId } from "@usine/core/computer";
import { jsonKey } from "@usine/core/json-key";
import { directoryName } from "@usine/executor/supervisor";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import type { ServerOrigin } from "../deployment.ts";
import { holdFileLock } from "../file-lock.ts";
import { ComputerStartError } from "./errors.ts";

/** The file in a data folder that a running link holds. */
const LINK_LOCK = "link.lock";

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

  if (Option.isSome(data)) {
    const root = path.resolve(data.value);
    yield* Effect.annotateCurrentSpan({ data: root });
    const id = yield* holdFolder(root).pipe(
      Effect.andThen(idIn(path.join(root, "id"))),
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

  const folders = path.join(home, ".usine", "computer");
  const selected = yield* Effect.gen(function* () {
    yield* fs.makeDirectory(folders, { recursive: true, mode: 0o700 });
    const id = yield* idIn(path.join(folders, `${directoryName(origin)}.id`));
    const root = yield* holdFreeFolder(path.join(folders, directoryName(jsonKey([origin, id]))));
    return { root, id };
  }).pipe(Effect.mapError((error) => unusable(folders, error)));
  yield* Effect.annotateCurrentSpan({ data: selected.root });
  return selected;
});
