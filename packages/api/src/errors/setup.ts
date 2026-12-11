import { Schema } from "effect";
import { ApiError } from "./api-error.ts";

// setup

/** The server serves no setup. */
export class SetupUnavailable extends ApiError<SetupUnavailable>()("setup.unavailable", 503, {}) {}

/** A GitHub App creation callback whose state doesn't match the browser's. */
export class AppCreationUnverified extends ApiError<AppCreationUnverified>()(
  "setup.app_creation_unverified",
  400,
  {},
) {}

/** The App creation expired or was already completed. */
export class AppCreationExpired extends ApiError<AppCreationExpired>()(
  "setup.app_creation_expired",
  400,
  {},
) {}

/** GitHub didn't convert the App manifest into an App. */
export class AppCreationFailed extends ApiError<AppCreationFailed>()(
  "setup.app_creation_failed",
  502,
  {},
) {}

/** The instance already has App credentials. */
export class AppExists extends ApiError<AppExists>()("setup.app_exists", 409, {}) {}

/** The App's private key can't sign. */
export class PrivateKeyUnusable extends ApiError<PrivateKeyUnusable>()(
  "setup.private_key_unusable",
  400,
  {},
) {}

/** The text to restore isn't App credentials. */
export class AppCredentialsInvalid extends ApiError<AppCredentialsInvalid>()(
  "setup.app_credentials_invalid",
  400,
  {},
) {}

/** The saved App credentials don't load; `detail` says why. */
export class AppCredentialsUnusable extends ApiError<AppCredentialsUnusable>()(
  "setup.app_credentials_unusable",
  409,
  { detail: Schema.String },
) {}

/** The App credentials couldn't be written; `detail` says why. */
export class AppCredentialsUnwritable extends ApiError<AppCredentialsUnwritable>()(
  "setup.app_credentials_unwritable",
  500,
  { detail: Schema.String },
) {}

/** Setup couldn't read the instance folder's setup files, or the App ID setting. */
export class SetupFilesUnreadable extends ApiError<SetupFilesUnreadable>()(
  "setup.files_unreadable",
  500,
  { part: Schema.Literals(["files", "app_id"]) },
) {}

/** Setup couldn't record that App creation started. */
export class ProgressUnwritable extends ApiError<ProgressUnwritable>()(
  "setup.progress_unwritable",
  500,
  {},
) {}

/** Setup couldn't check the App's installation and access. */
export class AppCheckFailed extends ApiError<AppCheckFailed>()("setup.app_check_failed", 502, {}) {}

/** The runtime runs, so setup can't change the GitHub identity or replace the App. */
export class RuntimeRunning extends ApiError<RuntimeRunning>()("setup.runtime_running", 409, {
  action: Schema.Literals(["identity", "replace_app"]),
}) {}

/** The environment sets the App, with the `count` variables `variables`. */
export class AppInEnvironment extends ApiError<AppInEnvironment>()(
  "setup.app_in_environment",
  409,
  { variables: Schema.String, count: Schema.Int },
) {}

/** The App credentials couldn't be set aside; `detail` says why. */
export class AppSetAsideFailed extends ApiError<AppSetAsideFailed>()(
  "setup.app_set_aside_failed",
  500,
  { detail: Schema.String },
) {}

/** Only the account `login` of the operator's token can choose to act as it. */
export class PersonalIdentityCaller extends ApiError<PersonalIdentityCaller>()(
  "setup.personal_identity_caller",
  403,
  { login: Schema.String },
) {}

/**
 * The configuration doesn't allow a personal identity: the worker `worker` of kind `kind` isn't
 * local, or webhooks are on. `worker` and `kind` are empty for `webhooks`.
 */
export class PersonalIdentityRefused extends ApiError<PersonalIdentityRefused>()(
  "setup.personal_identity_refused",
  409,
  {
    reason: Schema.Literals(["remote_worker", "webhooks"]),
    worker: Schema.String,
    kind: Schema.String,
  },
) {}

/** usine can't use the operator's token; `detail` says why. */
export class PersonalIdentityUnavailable extends ApiError<PersonalIdentityUnavailable>()(
  "setup.personal_identity_unavailable",
  409,
  { detail: Schema.String },
) {}

/** Setup couldn't check the access of the personal identity; `detail` says why. */
export class AccessCheckFailed extends ApiError<AccessCheckFailed>()(
  "setup.access_check_failed",
  502,
  { detail: Schema.String },
) {}

/** The errors of setup. */
export const setupErrors = [
  SetupUnavailable,
  AppCreationUnverified,
  AppCreationExpired,
  AppCreationFailed,
  AppExists,
  PrivateKeyUnusable,
  AppCredentialsInvalid,
  AppCredentialsUnusable,
  AppCredentialsUnwritable,
  SetupFilesUnreadable,
  ProgressUnwritable,
  AppCheckFailed,
  RuntimeRunning,
  AppInEnvironment,
  AppSetAsideFailed,
  PersonalIdentityCaller,
  PersonalIdentityRefused,
  PersonalIdentityUnavailable,
  AccessCheckFailed,
] as const;
