import { openai } from "@usine/core/agent/provider";
import { Effect, FileSystem, Option, Redacted, Schema } from "effect";
import { environmentHome } from "../continuation.ts";
import {
  HostApiKey,
  HostChatGptLogin,
  type HostEnvironment,
  type HostLogin,
  HostLoginUnreadable,
} from "../host-login/credential.ts";

/** The field of Codex's `auth.json` that holds an OpenAI API key. */
export const CODEX_API_KEY_FIELD = "OPENAI_API_KEY";

/** Returns Codex's home: `CODEX_HOME`, or `~/.codex`. */
export const codexHome = (environment: HostEnvironment): string =>
  Option.getOrElse(
    environmentHome({ ...environment }, "CODEX_HOME", ".codex").home,
    () => `${environment.HOME}/.codex`,
  );

/** Returns the file in which Codex, with file credential storage, keeps its login. */
export const codexAuthFile = (home: string) => `${home}/auth.json`;

const AuthFile = Schema.fromJsonString(
  Schema.Struct({
    [CODEX_API_KEY_FIELD]: Schema.optionalKey(Schema.NullOr(Schema.String)),
    tokens: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({ access_token: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
      ),
    ),
  }),
);
const decodeAuthFile = Schema.decodeUnknownEffect(AuthFile);
const nonEmpty = (value: string | null | undefined) =>
  Option.fromNullishOr(value).pipe(Option.filter((text) => text !== ""));

/**
 * The host login of Codex: the ChatGPT login in its `auth.json`, or else the OpenAI API key in
 * the same file, as usine reads the local Codex connection.
 */
export const codexHostLogin: HostLogin = {
  provider: openai,
  file: (environment) => codexAuthFile(codexHome(environment)),
  read: Effect.fn("CodexHostLogin.read")(function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const unreadable = (message: string) => HostLoginUnreadable.make({ file, message });
    if (!(yield* fs.exists(file).pipe(Effect.mapError((error) => unreadable(error.message)))))
      return Option.none();
    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError((error) => unreadable(error.message)));
    if (text.trim() === "") return Option.none();
    const auth = yield* decodeAuthFile(text).pipe(
      Effect.mapError(() => unreadable("it isn't a Codex auth.json")),
    );
    if (Option.isSome(nonEmpty(auth.tokens?.access_token)))
      return Option.some(HostChatGptLogin.make({ file }));
    return Option.map(nonEmpty(auth[CODEX_API_KEY_FIELD]), (key) =>
      HostApiKey.make({ key: Redacted.make(key), file }),
    );
  }),
  missing:
    "connect ChatGPT or an OpenAI API key in Settings > Provider connections or with `usine login chatgpt`, which sets the credential for the supervisor and for attempts.",
};
