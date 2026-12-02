import { anthropic } from "@usine/core/agent/provider";
import { Effect, FileSystem, Option, Redacted, Schema } from "effect";
import { environmentHome } from "../continuation.ts";
import {
  HostApiKey,
  type HostEnvironment,
  type HostLogin,
  HostLoginUnreadable,
  HostSubscriptionToken,
} from "../host-login/credential.ts";

/** The variable in the `env` of Claude Code's settings that holds a Claude setup token. */
export const CLAUDE_SUBSCRIPTION_VARIABLE = "CLAUDE_CODE_OAUTH_TOKEN";

/** The variable in the `env` of Claude Code's settings that holds an Anthropic API key. */
export const CLAUDE_API_KEY_VARIABLE = "ANTHROPIC_API_KEY";

/** Returns Claude Code's configuration directory: `CLAUDE_CONFIG_DIR`, or `~/.claude`. */
export const claudeHome = (environment: HostEnvironment): string =>
  Option.getOrElse(
    environmentHome({ ...environment }, "CLAUDE_CONFIG_DIR", ".claude").home,
    () => `${environment.HOME}/.claude`,
  );

/** Returns the settings file in which usine connects Claude for the host's Claude Code. */
export const claudeSettingsFile = (home: string) => `${home}/settings.json`;

const Settings = Schema.fromJsonString(
  Schema.Struct({
    env: Schema.optionalKey(
      Schema.Struct({
        [CLAUDE_API_KEY_VARIABLE]: Schema.optionalKey(Schema.String),
        [CLAUDE_SUBSCRIPTION_VARIABLE]: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
const decodeSettings = Schema.decodeUnknownEffect(Settings);
const secretOf = (value: string | undefined) =>
  Option.fromUndefinedOr(value).pipe(Option.filter((text) => text !== ""));

/**
 * The host login of Claude Code that an orchestrator route can use: the Anthropic API key or the
 * Claude setup token in the `env` of its settings file, in the order that Claude Code prefers
 * them. Claude Code's own login (`claude auth login`) refreshes, so it isn't read.
 */
export const claudeHostLogin: HostLogin = {
  provider: anthropic,
  file: (environment) => claudeSettingsFile(claudeHome(environment)),
  read: Effect.fn("ClaudeHostLogin.read")(function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const unreadable = (message: string) => HostLoginUnreadable.make({ file, message });
    if (!(yield* fs.exists(file).pipe(Effect.mapError((error) => unreadable(error.message)))))
      return Option.none();
    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError((error) => unreadable(error.message)));
    if (text.trim() === "") return Option.none();
    const settings = yield* decodeSettings(text).pipe(
      Effect.mapError(() =>
        unreadable("it isn't a JSON object whose env holds its credential variables as strings"),
      ),
    );
    const env = settings.env ?? {};
    const key = secretOf(env[CLAUDE_API_KEY_VARIABLE]);
    if (Option.isSome(key))
      return Option.some(HostApiKey.make({ key: Redacted.make(key.value), file }));
    return Option.map(secretOf(env[CLAUDE_SUBSCRIPTION_VARIABLE]), (token) =>
      HostSubscriptionToken.make({ token: Redacted.make(token), file }),
    );
  }),
  missing:
    "connect Claude in Settings > Provider connections or with `usine login claude`, which sets the credential for the supervisor and for attempts. The supervisor doesn't use Claude Code's own login (`claude auth login`).",
};
