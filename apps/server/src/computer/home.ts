import { TurnMessage } from "@usine/api/computer/link";
import { Effect, FileSystem, RegExp, Schema } from "effect";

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
const NAME = String.raw`\p{L}\p{N}\p{M}_\-`;

/**
 * Where a path can start: not after a name, `.` or `~`, whose path would go on. The letter before
 * it can also end an escaped line break or tab, a terminal color, or an option such as `-I`.
 */
const PATH_START = [
  String.raw`(?<![${NAME}.~])`,
  String.raw`(?<=\\[nrt])`,
  String.raw`(?<=\[[\d;]*[mK])`,
  String.raw`(?<=(?<![${NAME}])-[A-Za-z])`,
].join("|");

/** Where the name of a folder ends. A `.` ends it only when no name follows, as in a sentence. */
const NAME_END = String.raw`(?![${NAME}]|\.[${NAME}])`;

/** Returns a function that replaces each of `folders` at the start of a path in a text by `~`. */
const replacing = (folders: ReadonlyArray<string>) => {
  if (folders.length === 0) return (text: string) => text;
  const names = folders.map(RegExp.escape).join("|");
  const pattern = new RegExp.RegExp(`(?:${PATH_START})(?:${names})${NAME_END}`, "gu");
  return (text: string) => text.replaceAll(pattern, "~");
};

const isText = Schema.is(Schema.String);
const isList = Schema.is(Schema.Array(Schema.Json));
const isObject = Schema.is(Schema.JsonObject);

/** Returns `value` with `replace` applied to every string in it, the names of fields included. */
const mapStrings = (value: Schema.Json, replace: (text: string) => string): Schema.Json => {
  if (isText(value)) return replace(value);
  if (isList(value)) return value.map((item) => mapStrings(item, replace));
  if (isObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([name, field]) => [replace(name), mapStrings(field, replace)]),
    );
  return value;
};

const MessageJson = Schema.toCodecJson(TurnMessage);
const encode = Schema.encodeEffect(MessageJson);
const decode = Schema.decodeUnknownEffect(MessageJson);

/**
 * Returns a function that replaces the member's home `folders` by `~` in what the readers of a
 * conversation can see of a turn's message: the home folder can name the member's account. The
 * folders of the seat and of the saved session stay, since the instance sends them back to resume
 * the session, and shows them to no one.
 */
export const hidingHome = (folders: ReadonlyArray<string>) => {
  const replace = replacing(folders);
  return (message: TurnMessage): Effect.Effect<TurnMessage> => {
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
  };
};
