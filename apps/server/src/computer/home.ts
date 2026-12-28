import { TurnMessage } from "@usine/api/computer/link";
import { Effect, FileSystem, Predicate, RegExp, Schema } from "effect";

/**
 * Returns the paths that name the member's home folder: `home`, and the folder that it links to.
 * It returns none for the root folder, which names no one.
 */
export const homeFolders = Effect.fn("Computer.homeFolders")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const real = yield* fs.realPath(home).pipe(
    Effect.catch(({ message }) =>
      Effect.logWarning("Can't tell whether the home folder is a link. Turns hide only its path", {
        reason: message,
      }).pipe(Effect.as(home)),
    ),
  );
  const folders = new Set([home, real].map((folder) => folder.replace(/\/+$/u, "")));
  folders.delete("");
  if (folders.size === 0)
    yield* Effect.logInfo("Turns hide no home folder, since it is the root folder", { home });
  return [...folders];
});

type Replace = (text: string) => string;

/** What continues the name of a folder, such as in `H2`, `H-old`, or `H.bak` for the home folder `H`. */
const NAME_CONTINUES = String.raw`[\p{L}\p{N}\p{M}_\-]|[.+@~][\p{L}\p{N}]`;

/**
 * Returns the function that replaces each of `folders` by `~`, wherever it is in a text, unless its
 * name continues. Case is ignored, because macOS opens a folder whatever the case of its path.
 */
const replacing = (folders: ReadonlyArray<string>): Replace => {
  if (folders.length === 0) return (text) => text;
  // One folder can be the start of the other, so the longest is tried first.
  const longestFirst = [...folders].sort((a, b) => b.length - a.length);
  const names = longestFirst.map(RegExp.escape).join("|");
  const pattern = new RegExp.RegExp(`(?:${names})(?!${NAME_CONTINUES})`, "giu");
  return (text) => text.replaceAll(pattern, "~");
};

const isList = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value);
const isObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

/**
 * Returns a function that renames each of an object's fields `names`. A replaced name that another
 * field has gets a number, such as `~/a.md (2)`, so that no field is lost.
 */
const renaming = (names: ReadonlyArray<string>, replace: Replace): Replace => {
  const taken = new Set(names.filter((name) => replace(name) === name));
  return (name) => {
    const replaced = replace(name);
    if (replaced === name) return name;
    let free = replaced;
    for (let count = 2; taken.has(free); count += 1) free = `${replaced} (${count})`;
    taken.add(free);
    return free;
  };
};

/** Returns `value` with `replace` applied to every string in it, the names of fields included. */
const mapStrings = (value: Schema.Json, replace: Replace): Schema.Json => {
  if (Predicate.isString(value)) return replace(value);
  if (isList(value)) return value.map((item) => mapStrings(item, replace));
  if (!isObject(value)) return value;
  const rename = renaming(Object.keys(value), replace);
  return Object.fromEntries(
    Object.entries(value).map(([name, field]) => [rename(name), mapStrings(field, replace)]),
  );
};

/** Whether `replace` gives two fields of an object in `value` the same name. */
const mergesFields = (value: Schema.Json, replace: Replace): boolean => {
  if (isList(value)) return value.some((item) => mergesFields(item, replace));
  if (!isObject(value)) return false;
  const names = Object.keys(value);
  return (
    new Set(names.map(replace)).size < names.length ||
    Object.values(value).some((field) => mergesFields(field, replace))
  );
};

const MessageJson = Schema.toCodecJson(TurnMessage);
const encode = Schema.encodeEffect(MessageJson);
const decode = Schema.decodeUnknownEffect(MessageJson);

/** Hides the member's home `folders`, which can name the member's account, from a turn's readers. */
export const hidingHome = (folders: ReadonlyArray<string>) => {
  const replace = replacing(folders);
  return {
    /**
     * Returns `message` with `~` for the home folder in what the readers of a conversation can see.
     * The folders of the seat and of the saved session stay, since the instance sends them back to
     * resume the session, and shows them to no one.
     */
    hide: (message: TurnMessage): Effect.Effect<TurnMessage> => {
      switch (message._tag) {
        case "SeatOpened":
          return Effect.succeed(message);
        case "TurnAnswered":
          return Effect.succeed({ ...message, message: replace(message.message) });
        default:
          return encode(message).pipe(
            Effect.flatMap((json) => decode(mapStrings(json, replace))),
            Effect.orDie,
          );
      }
    },
    /** Whether a tool's `input` has two fields that `hide` would have to tell apart by a number. */
    isAmbiguous: (input: Schema.Json) => mergesFields(input, replace),
  };
};
