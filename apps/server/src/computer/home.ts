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

/** The markers of a line in a diff, which can precede what the line has. */
const MARKERS = String.raw`[+\-]*`;

/** Returns the pattern of a lowercase `word` in any case. */
const inAnyCase = (word: string) =>
  word.replaceAll(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`);

/** A file URL with the host `localhost`. A scheme such as `git+file` is one too, `vscode-file` isn't. */
const LOCAL_FILE_URL = String.raw`(?:(?:${BOUNDARY})${MARKERS}|\+)${inAnyCase("file")}:\/\/${inAnyCase("localhost")}`;

/** A URL up to the end of its host and port. The host can be an IPv6 address, and the port empty. */
const URL_HOST = [
  String.raw`[A-Za-z\d+.\-]:\/\/(?:[^\s\/"'\x60<>]*@)?`,
  String.raw`(?:\[[^\s\/\[\]]+\]|[\p{L}\p{N}\p{M}._~%\-]+)(?::\d*)?`,
].join("");

/** What the path of a URL on this computer follows: the `://` of a URL without a host, or `file://localhost`. */
const LOCAL_URL = String.raw`:\/{2,3}|${LOCAL_FILE_URL}`;

/**
 * Where a path can start: at a boundary, also with the markers of a line in a diff or an option such
 * as `-I` between them, or in a local URL. The path of a URL with another host isn't on this computer.
 */
const PATH_START = [
  String.raw`(?<!${URL_HOST})(?<=(?:${BOUNDARY})${MARKERS}(?:-[A-Za-z])?)`,
  String.raw`(?<=${LOCAL_URL})`,
].join("|");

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

/** A number that a copy of a folder has, such as in `H (1)/a.md` for the home folder `H`. */
const COPY = String.raw`\p{Z}\(\d+\)`;

/** What the rest of a folder's name can have without quotes. The others separate the items of a list. */
const NAME_REST = String.raw`[^\/\p{Cc}"'\x60:;,|<>\\]`;

/** A separator inside a path, and not at the start of one such as `/x`, `./x`, `$A/x`, or `-I/x`. */
const INNER_SEPARATOR = String.raw`(?<![\p{Z}\p{Ps}=,&:;](?:[.~+\-]*|[+\-]*-[A-Za-z]|\$\w*))\/`;

/** An option before a path in the same argument, such as `--data=` or `-I`. */
const OPTION = String.raw`(?:-[\w\-]*=?)?`;

/** The rest of a path after a separator, with no space next to a separator and no end of a sentence. */
const PATH_REST = String.raw`(?!\p{Z})(?:[^\/\p{Cc}"\x60\\]|(?<!\p{Z})\/(?!\p{Z})){0,4096}(?<![\p{Z}.!?])`;

/** The end of the name of a field whose strings are paths, such as `file_path`, `filePath`, or `cwd`. */
const PATH_FIELD = String.raw`(?:${inAnyCase("(?:path|file|filename|folder|dir|cwd)s?|director(?:y|ies)")})`;

/** A character inside the quotes that `QUOTED_START` found. */
const IN_QUOTES = String.raw`(?!\k<quote>)[^\p{Cc}]`;

/**
 * The start of a quoted argument that is a path. In quotes, a variable such as `HOME=` starts a shell
 * command instead, where a space ends the path.
 */
const QUOTED_START = String.raw`(?<=(?<quote>["'\x60])${OPTION})`;

/**
 * The rest of a quoted path to another folder, such as `H Archive` or `H, Jr./a.md`. Only a space next
 * to a later separator shows a text or a list of paths there, since names can have any punctuation.
 */
const QUOTED_OTHER = [
  String.raw`(?=[\p{Z}=,&'])(?=(?:${IN_QUOTES}(?<!\/)){0,255}[\p{L}\p{N}])`,
  String.raw`(?:(?!\k<quote>)[^\/\p{Cc}"\x60|<>\\]){1,255}`,
  String.raw`(?:${INNER_SEPARATOR}(?!\p{Z}|(?:${IN_QUOTES}){0,4096}(?:\p{Z}\/|\/\p{Z}))`,
  String.raw`|(?<!\p{Z})\\*\k<quote>)`,
].join("");

/** The opening quote of a field's string in JSON, unless the name of the field tells that it's a path. */
const JSON_TEXT_START = String.raw`(?<=(?<!${PATH_FIELD}\\*)"\s{0,16}:\s{0,16}\\*")`;

/** The rest of a string in JSON that is a text and no path: it has no separator, or ends a sentence. */
const JSON_TEXT_REST = String.raw`(?:[^\/\p{Cc}"]{0,255}|[^\p{Cc}"]{0,4096}[.!?])\\*"`;

/** The rest of the first name of a string that is a path, when it names another folder. */
const PATH_OTHER = String.raw`[^\/:\p{Cc}]*[\p{L}\p{N}]`;

type Replace = (text: string) => string;

/**
 * Returns the functions that replace each of `folders` at the start of a path by `~`:
 *
 * - `inText` takes a text, in which a path can have spaces only in quotes.
 * - `inData` takes a string that can be a text or, as a whole, a path with spaces.
 * - `inPath` takes a string that is a path.
 */
const replacing = (folders: ReadonlyArray<string>) => {
  const unchanged: Replace = (text) => text;
  if (folders.length === 0) return { inText: unchanged, inData: unchanged, inPath: unchanged };
  const names = `(?:${folders.map(RegExp.escape).join("|")})`;
  const others = [
    String.raw`\/*${names}${COPY}\/`,
    String.raw`\/*${names}=(?:(?!\p{Z})${NAME_REST}){1,255}${INNER_SEPARATOR}`,
    String.raw`${QUOTED_START}(?!${JSON_TEXT_START}\/*${names}${JSON_TEXT_REST})\/*${names}${QUOTED_OTHER}`,
  ];
  const nameEnd = String.raw`(?:${NAME_END}|(?<=(?:${LOCAL_URL})\/*${names})(?=#))`;
  const replacingExcept = (...exceptions: ReadonlyArray<string>): Replace => {
    // The first lookahead skips the costly search for a start everywhere but at a separator.
    const pattern = new RegExp.RegExp(
      String.raw`(?=\/)(?:${PATH_START})(?!${[...others, ...exceptions].join("|")})${REPEATED}${names}${nameEnd}`,
      "gu",
    );
    return (text) => text.replaceAll(pattern, "~");
  };
  const rest = String.raw`(?:[\p{Z}=]${NAME_REST}{0,255}${INNER_SEPARATOR}${PATH_REST}|${COPY})$`;
  return {
    inText: replacingExcept(),
    inData: replacingExcept(String.raw`(?<=^${OPTION})\/*${names}${rest}`),
    inPath: replacingExcept(String.raw`^\/*${names}${PATH_OTHER}`),
  };
};

/** The functions that replace the home folder in the names of an object's fields and in their values. */
interface Replacing {
  readonly inName: Replace;
  readonly inField: (name: string) => Replace;
}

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

/**
 * Returns `value` with the home folder replaced in every string in it, the names of fields included.
 * `replace` applies to a string, and to those of a list.
 */
const mapStrings = (value: Schema.Json, replacing: Replacing, replace: Replace): Schema.Json => {
  if (Predicate.isString(value)) return replace(value);
  if (isList(value)) return value.map((item) => mapStrings(item, replacing, replace));
  if (!isObject(value)) return value;
  const rename = renaming(Object.keys(value), replacing.inName);
  return Object.fromEntries(
    Object.entries(value).map(([name, field]) => [
      rename(name),
      mapStrings(field, replacing, replacing.inField(name)),
    ]),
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

/** Whether `message` has the input or the output of a tool, whose strings and names can be paths. */
const hasToolData = (message: TurnMessage) =>
  message._tag === "ToolCalled" ||
  (message._tag === "TurnEmitted" &&
    (message.event._tag === "ToolStarted" || message.event._tag === "ToolFinished"));

/** Hides the member's home `folders`, which can name the member's account, from a turn's readers. */
export const hidingHome = (folders: ReadonlyArray<string>) => {
  const { inText, inData, inPath } = replacing(folders);
  const pathField = new RegExp.RegExp(`${PATH_FIELD}$`, "u");
  const ofText: Replacing = { inName: inText, inField: () => inText };
  const ofTool: Replacing = {
    inName: inPath,
    inField: (name) => (pathField.test(name) ? inPath : inData),
  };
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
          return Effect.succeed({ ...message, message: inText(message.message) });
        default:
          return encode(message).pipe(
            Effect.flatMap((json) =>
              decode(mapStrings(json, hasToolData(message) ? ofTool : ofText, inText)),
            ),
            Effect.orDie,
          );
      }
    },
    /** Whether a tool's `input` has two fields that `hide` would have to tell apart by a number. */
    isAmbiguous: (input: Schema.Json) => mergesFields(input, inPath),
  };
};
