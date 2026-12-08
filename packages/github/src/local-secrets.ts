import { InstanceDirectory } from "@usine/core/instance";
import {
  type Brand,
  Config,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
} from "effect";
import {
  AppCredentials,
  AppId,
  GitHubCredentials,
  PrivateKey,
  RedactedPrivateKey,
} from "./credentials.ts";

/** The credential file path relative to the instance directory; the file must have mode 0600 (ADR 0011). */
export const GITHUB_APP_SECRETS_PATH = ".usine/github-app.json";

/** An invalid App ID or private key in the environment; loading fails instead of using the file value. */
export class EnvironmentCredentialsError extends Schema.TaggedError<
  EnvironmentCredentialsError,
  Brand.Brand<"@usine/github/local-secrets/EnvironmentCredentialsError">
>("@usine/github/EnvironmentCredentialsError")("EnvironmentCredentialsError", {
  /** Instructions for correcting `USINE_GITHUB_APP_ID` or `USINE_GITHUB_PRIVATE_KEY`, without their values. */
  message: Schema.NonEmptyString,
}) {}

/** A secrets file failure: `read` for inaccessible files, `permissions` for a non-file or mode other than 0600, `parse` for invalid credentials or JSON, or `write` for a failed save. */
export const SecretsFileReason = Schema.Literals(["read", "permissions", "parse", "write"]);
export type SecretsFileReason = typeof SecretsFileReason.Type;

/** A credential file that cannot be read, does not have mode 0600, or fails JSON or credential validation. */
export class SecretsFileError extends Schema.TaggedError<
  SecretsFileError,
  Brand.Brand<"@usine/github/local-secrets/SecretsFileError">
>("@usine/github/SecretsFileError")("SecretsFileError", {
  /** The resolved credential file path under the instance directory. */
  path: Schema.NonEmptyString,
  /** The file access, permissions, or parsing failure category. */
  reason: SecretsFileReason,
  /** An operator-facing explanation that does not include credential contents. */
  message: Schema.NonEmptyString,
}) {}

/** A failure to load App credentials from environment variables or the instance's secrets file. */
export const LocalSecretsError = Schema.Union([EnvironmentCredentialsError, SecretsFileError]);
export type LocalSecretsError = typeof LocalSecretsError.Type;

const AppIdFromString = Schema.FiniteFromString.pipe(Schema.decodeTo(AppId));

/** Each variable is optional; a set but invalid one is an error, not a fallback to the file. */
const environment = Config.all({
  appId: Config.option(Config.schema(AppIdFromString, "USINE_GITHUB_APP_ID")),
  privateKey: Config.option(Config.schema(RedactedPrivateKey, "USINE_GITHUB_PRIVATE_KEY")),
});

/** Runtime App credentials, including optional user authorization and webhook secrets. */
export class GitHubAppSecrets extends Schema.Class<
  GitHubAppSecrets,
  Brand.Brand<"@usine/github/local-secrets/GitHubAppSecrets">
>("GitHubAppSecrets")({
  ...AppCredentials.fields,
  clientId: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  clientSecret: Schema.NonEmptyString.pipe(Schema.RedactedFromValue, Schema.OptionFromOptionalKey),
  webhookSecret: Schema.NonEmptyString.pipe(Schema.RedactedFromValue, Schema.OptionFromOptionalKey),
}) {}

const secretsFileKeys = {
  appId: "app_id",
  privateKey: "private_key",
  clientId: "client_id",
  clientSecret: "client_secret",
  webhookSecret: "webhook_secret",
} as const;

/** Decodes the runtime file; legacy files can omit user authorization and webhook fields. */
export const GitHubAppSecretsFromJson = Schema.fromJsonString(
  GitHubAppSecrets.pipe(Schema.encodeKeys(secretsFileKeys)),
);
const decodeCredentialsFile = Schema.decodeUnknownEffect(GitHubAppSecretsFromJson);

// Only file persistence unwraps secrets; encoding GitHubAppSecrets still rejects private keys.
const SecretsFileContents = Schema.Struct({
  ...GitHubAppSecrets.fields,
  privateKey: PrivateKey,
  clientSecret: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  webhookSecret: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
}).pipe(Schema.encodeKeys(secretsFileKeys));
const encodeSecretsFile = Schema.encodeEffect(Schema.fromJsonString(SecretsFileContents));

const readSecretsFile = Effect.fn("GitHubCredentials.readSecretsFile")(function* (
  root: InstanceDirectory,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const secretsPath = path.join(root, GITHUB_APP_SECRETS_PATH);
  const fail = (reason: SecretsFileReason, message: string) =>
    SecretsFileError.make({ path: secretsPath, reason, message });
  const unreadable = () => fail("read", `Could not read GitHub App secrets at ${secretsPath}`);

  const info = yield* fileSystem.stat(secretsPath).pipe(Effect.mapError(unreadable));
  if (info.type !== "File" || (info.mode & 0o777) !== 0o600) {
    return yield* fail(
      "permissions",
      `${secretsPath} must be a regular file with mode 0600. Run chmod 600 ${secretsPath}.`,
    );
  }
  const source = yield* fileSystem.readFileString(secretsPath).pipe(Effect.mapError(unreadable));
  return yield* decodeCredentialsFile(source, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() =>
      fail(
        "parse",
        `${secretsPath} is invalid. Expected app_id, private_key, and optional client_id, client_secret, and webhook_secret.`,
      ),
    ),
  );
});

/**
 * Loads the orchestrator's App credentials. An environment variable overrides its file field,
 * and the file isn't read if both variables are set. `root` is the instance directory containing
 * `.usine/github-app.json`. The overrides are `USINE_GITHUB_APP_ID` and
 * `USINE_GITHUB_PRIVATE_KEY`; an invalid override fails even if the file is valid. When needed,
 * the file must be a regular file with mode 0600 and JSON containing `app_id` and
 * `private_key`, with optional client and webhook fields. Failures use `EnvironmentCredentialsError` or `SecretsFileError` (ADR 0011).
 */
export const loadLocalCredentials = Effect.fn("GitHubCredentials.loadLocal")(function* (
  root: InstanceDirectory,
) {
  const env = yield* environment.pipe(
    Effect.mapError(() =>
      EnvironmentCredentialsError.make({
        message:
          "USINE_GITHUB_APP_ID or USINE_GITHUB_PRIVATE_KEY is invalid. Set USINE_GITHUB_APP_ID to the numeric App ID and USINE_GITHUB_PRIVATE_KEY to the App's PEM private key.",
      }),
    ),
  );
  if (Option.isSome(env.appId) && Option.isSome(env.privateKey)) {
    return AppCredentials.make({ appId: env.appId.value, privateKey: env.privateKey.value });
  }
  const file = yield* readSecretsFile(root);
  return AppCredentials.make({
    appId: Option.getOrElse(env.appId, () => file.appId),
    privateKey: Option.getOrElse(env.privateKey, () => file.privateKey),
  });
});

/** Provides App credentials loaded once from `root`, the instance directory, and environment overrides. Requires file and path services; credential loading failures fail layer construction. */
export const localSecretsLayer = (
  root: InstanceDirectory,
): Layer.Layer<GitHubCredentials, LocalSecretsError, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(GitHubCredentials, loadLocalCredentials(root));

/** Reads the runtime secrets, returning `None` when the file does not exist. */
export const loadLocalSecrets = Effect.fn("GitHubCredentials.loadSecrets")(function* (
  root: InstanceDirectory,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(root, GITHUB_APP_SECRETS_PATH);
  const exists = yield* fs.exists(target).pipe(
    Effect.mapError(() =>
      SecretsFileError.make({
        path: target,
        reason: "read",
        message: `Could not read GitHub App secrets at ${target}`,
      }),
    ),
  );
  if (!exists) return Option.none();
  const secrets = yield* readSecretsFile(root);
  return Option.some(secrets);
});

/**
 * Renames `.usine/github-app.json` under `root`, the instance directory, to
 * `.usine/github-app.replaced-<yyyyMMddTHHmmssZ>.json` with mode 0600, so that the instance has no
 * App credentials. Returns the new path, or `None` when the file doesn't exist. Fails with
 * `SecretsFileError` when a file with the new name exists or the rename fails.
 */
export const setAsideLocalSecrets = Effect.fn("GitHubCredentials.setAsideSecrets")(function* (
  root: InstanceDirectory,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(root, GITHUB_APP_SECRETS_PATH);
  const fail = (reason: SecretsFileReason, message: string) =>
    SecretsFileError.make({ path: target, reason, message });
  const exists = yield* fs
    .exists(target)
    .pipe(Effect.mapError(() => fail("read", `Could not read GitHub App secrets at ${target}`)));
  if (!exists) {
    yield* Effect.logInfo("No GitHub App credentials to set aside", { path: target });
    return Option.none<string>();
  }
  const now = yield* DateTime.now;
  const stamp = DateTime.formatIso(now).replace(/[-:]|\.\d+/gu, "");
  const destination = path.join(path.dirname(target), `github-app.replaced-${stamp}.json`);
  const moved = Effect.gen(function* () {
    // A rename would silently replace the backup of another App.
    if (yield* fs.exists(destination))
      return yield* fail(
        "write",
        `Could not set aside the GitHub App secrets: ${destination} already exists. Try again in a second.`,
      );
    yield* fs.chmod(target, 0o600);
    yield* fs.rename(target, destination);
  });
  yield* moved.pipe(
    Effect.catchTag("PlatformError", () =>
      fail(
        "write",
        `Could not move GitHub App secrets from ${target} to ${destination}. Check the permissions of ${path.dirname(target)}.`,
      ),
    ),
  );
  yield* Effect.logInfo("GitHub App credentials set aside", { path: destination });
  return Option.some(destination);
});

/** Atomically replaces the runtime secrets with a mode 0600 file. */
export const writeLocalSecrets = Effect.fn("GitHubCredentials.writeSecrets")(function* (
  root: InstanceDirectory,
  secrets: GitHubAppSecrets,
) {
  yield* Effect.annotateCurrentSpan({ appId: secrets.appId });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(root, GITHUB_APP_SECRETS_PATH);
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      const temporary = yield* fs.makeTempDirectoryScoped({
        directory: path.dirname(target),
        prefix: ".github-app-",
      });
      const source = path.join(temporary, "secrets.json");
      const serialized = yield* encodeSecretsFile({
        appId: secrets.appId,
        privateKey: Redacted.value(secrets.privateKey),
        clientId: secrets.clientId,
        clientSecret: Option.map(secrets.clientSecret, Redacted.value),
        webhookSecret: Option.map(secrets.webhookSecret, Redacted.value),
      }).pipe(Effect.orDie);
      yield* fs.writeFileString(source, serialized, { mode: 0o600, flag: "wx" });
      yield* fs.rename(source, target);
    }),
  ).pipe(
    Effect.mapError(() =>
      SecretsFileError.make({
        path: target,
        reason: "write",
        message: `Could not save GitHub App secrets at ${target}. Check directory permissions and retry setup.`,
      }),
    ),
  );
  yield* Effect.logInfo("GitHub App credentials saved", { appId: secrets.appId });
});
