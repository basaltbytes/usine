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

/** The characters that continue the name of a file or folder, for a class of a regular expression. */
const NAME = String.raw`\p{L}\p{N}\p{M}_+\-`;

/** What a path can follow: no name and no other path, or an escaped line break or tab, or a color. */
const BOUNDARY = [
  String.raw`(?<![${NAME}.~\/])`,
  String.raw`(?<=\\[nrt])`,
  String.raw`(?<=\[[\d;]*[mK])`,
].join("|");

/**
 * Where a path can start: at a boundary, also with the markers of a line in a diff or an option such
 * as `-I` between them, after the `://` of a URL without a host, or after `file://localhost`.
 */
const PATH_START = String.raw`(?<=(?:${BOUNDARY})[+\-]*(?:-[A-Za-z])?|:\/{2,3}|\bfile:\/\/localhost)`;

/** The separators that a path can repeat at its start. Those of a URL belong to the URL. */
const REPEATED = String.raw`(?:(?<![:\/])\/+)?`;

/**
 * What ends a path in a text: a space or control character, a closing bracket, a quote, other
 * punctuation, or an escape such as `\n` or `\"`, but not the `\ ` of a space in a name.
 */
const DELIMITER = [
  String.raw`[\p{Z}\p{Cc}\p{Pe}\p{Pi}\p{Pf}"'\x60,:;?*|&=<>{–—…。、，：；！？]`,
  String.raw`\\+(?:[\w"'\x60\r\n]|$)`,
].join("|");

/**
 * Where the name of a folder ends: at a separator, a delimiter, or the end of the text. Characters
 * that names also have, such as the `.` of a sentence or the `$` of a prompt, can precede the last two.
 */
const NAME_END = String.raw`(?=\/|[.@~#$%^!]*(?:$|${DELIMITER}))`;

/** Returns a function that replaces each of `folders` at the start of a path in a text by `~`. */
const replacing = (folders: ReadonlyArray<string>) => {
  if (folders.length === 0) return (text: string) => text;
  const names = folders.map(RegExp.escape).join("|");
  // The first lookahead skips the costly search for a start everywhere but at a separator.
  const pattern = new RegExp.RegExp(
    String.raw`(?=\/)${PATH_START}${REPEATED}(?:${names})${NAME_END}`,
    "gu",
  );
  return (text: string) => text.replaceAll(pattern, "~");
};

type Replace = (text: string) => string;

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
