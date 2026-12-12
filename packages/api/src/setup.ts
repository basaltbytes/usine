import { StaleOn } from "./changes.ts";
import { GitHubIdentityKind } from "@usine/core/github-identity";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { WorkerKind, WorkerName, WriterLogin } from "@usine/core/worker";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { AppReturnUrl, AuthenticationHttpPolicy } from "./auth.ts";
import {
  AccessCheckFailed,
  AppCheckFailed,
  AppCredentialsInvalid,
  AppCredentialsUnusable,
  AppCredentialsUnwritable,
  AppReturnRefused,
  AppExists,
  AppInEnvironment,
  AppSetAsideFailed,
  ConfigurationMissing,
  LoginTaken,
  MemberExists,
  NoPersonalIdentity,
  NotAMember,
  PersonalIdentityCaller,
  PersonalIdentityRefused,
  PersonalIdentityUnavailable,
  PrivateKeyUnusable,
  ProgressUnwritable,
  RuntimeRunning,
  SetupCompleted,
  SetupFilesUnreadable,
  SetupUnavailable,
  SignInRateLimited,
  StoreFailed,
} from "./errors/errors.ts";
import { configurationErrors } from "./operator/errors.ts";
import { AccessProblemEntry } from "./github/access.ts";
import { GitHubAccount, TokenSource, WorkflowAccess } from "./github/records.ts";

/** The registry before the App exists: its repositories, and the account that owns each. */
const RegistryOwners = {
  /** The distinct owners of `repositories`, in registry order. */
  owners: Schema.Array(GitHubAccount),
  repositories: Schema.Array(RepositoryName),
};

/** The access problems of registry repositories that don't stop setup. */
const Warnings = { problems: Schema.Array(AccessProblemEntry) };

/** usine can act on GitHub as the account of the operator's token. */
const PersonalReady = Schema.TaggedStruct("PersonalReady", {
  /** The operator's GitHub login, which usine's writes would appear under. */
  login: WriterLogin,
  /** Where usine reads the operator's token: `gh`, or `environment` for `USINE_GITHUB_TOKEN`. */
  source: TokenSource,
  workflows: WorkflowAccess,
});

/** usine can't use the operator's token, for the reason that `message` gives. */
const PersonalUnavailable = Schema.TaggedStruct("PersonalUnavailable", {
  /** What to fix, such as signing in to gh. */
  message: Schema.String,
});

/** A worker isn't local, so its attempts can't get the operator's own token. */
const PersonalNotLocal = Schema.TaggedStruct("PersonalNotLocal", {
  /** The first worker in the configuration that isn't local. */
  worker: WorkerName,
  kind: WorkerKind,
});

/** Whether the instance could act on GitHub as the operator's own account. */
export const PersonalOption = Schema.Union([PersonalReady, PersonalUnavailable, PersonalNotLocal]);
export type PersonalOption = typeof PersonalOption.Type;

export const SetupState = Schema.Union([
  /**
   * The instance acts as its GitHub App and has no App credentials, so setup offers the choice
   * between a personal identity and a new App.
   */
  Schema.TaggedStruct("NoApp", {
    ...RegistryOwners,
    personal: PersonalOption,
    /** Whether `.usine` has the credentials of an App that was set aside to create another one. */
    replaced: Schema.Boolean,
  }),
  /**
   * The instance acts as a personal identity, and the account of the token isn't signed in yet.
   * Setup checks the access to the registry repositories before it signs the account in.
   */
  PersonalReady,
  /** The instance acts as a personal identity, and usine can't use the token. */
  PersonalUnavailable,
  Schema.TaggedStruct("MissingKey", { message: Schema.String, ...RegistryOwners }),
  /**
   * The App can't work on any registry repository: a problem affects every repository, or no
   * registry repository is covered.
   */
  Schema.TaggedStruct("NeedsInstallation", {
    problems: Schema.NonEmptyArray(AccessProblemEntry),
  }),
  Schema.TaggedStruct("Repositories", {
    signIn: Schema.Boolean,
    github: Schema.Boolean,
    ...Warnings,
  }),
  Schema.TaggedStruct("Ready", Warnings),
]);
export type SetupState = typeof SetupState.Type;

/** A registry repository that the account of a personal identity can't use, and why. */
export const RefusedRepository = Schema.Struct({
  repository: RepositoryName,
  /** The access to grant, such as push access to the repository. */
  message: Schema.String,
});
export type RefusedRepository = typeof RefusedRepository.Type;

/** The result of choosing how the instance acts on GitHub during setup. */
export const SetupIdentityOutcome = Schema.Union([
  /** The choice is saved. With a personal identity, the browser is signed in as its account. */
  Schema.TaggedStruct("Saved", {}),
  /** The account of the personal identity can't use these registry repositories; nothing is saved. */
  Schema.TaggedStruct("AccessRefused", {
    repositories: Schema.NonEmptyArray(RefusedRepository),
  }),
]);
export type SetupIdentityOutcome = typeof SetupIdentityOutcome.Type;

/** The body of `manifest`: the name of the GitHub App to create, and the organization to own it. */
export const ManifestRequest = Schema.Struct({
  returnTo: Schema.optionalKey(AppReturnUrl),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(34)),
  organization: Schema.OptionFromOptionalKey(OperatorLogin),
});

/** The body of `restore`: the text of a saved App credentials file. */
export const RestoreRequest = Schema.Struct({ credentials: Schema.NonEmptyString });

/** How the instance should act on GitHub: as the operator's own account, or as a GitHub App. */
export const IdentityRequest = Schema.Struct({ identity: GitHubIdentityKind });

const acknowledged = Schema.Struct({ ok: Schema.Literal(true) });
/** The refusals of App credentials to save. */
const saveErrors = [
  SetupUnavailable,
  AppExists,
  PrivateKeyUnusable,
  AppCredentialsUnwritable,
] as const;

/** Setup of a new instance: how it acts on GitHub, its App credentials, and its activation. */
export const SetupApi = HttpApiGroup.make("setup")
  .annotate(OpenApi.Title, "Setup")
  .add(
    HttpApiEndpoint.get("status", "/api/setup", {
      success: SetupState,
      error: [SetupUnavailable, SetupFilesUnreadable, AppCheckFailed, StoreFailed],
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Read setup progress")
      .annotate(
        OpenApi.Description,
        "Checks App credentials, the installation, each repository in the registry, sign-in, and registry state, and returns each access problem with its cause. Without App credentials, returns the registry repositories, whether GitHub knows each owner as a user or an organization, and whether usine can act as the account of the operator's token instead. With a personal identity, returns why usine can't use the token, or the account to sign in.",
      ),
    HttpApiEndpoint.post("identity", "/api/setup/identity", {
      payload: IdentityRequest,
      success: SetupIdentityOutcome,
      error: [
        SetupUnavailable,
        RuntimeRunning,
        PersonalIdentityRefused,
        PersonalIdentityUnavailable,
        PersonalIdentityCaller,
        AccessCheckFailed,
        ...configurationErrors,
        NotAMember,
        MemberExists,
        SetupCompleted,
        LoginTaken,
        ConfigurationMissing,
        NoPersonalIdentity,
      ],
    })
      .annotate(OpenApi.Summary, "Choose how usine acts on GitHub")
      .annotate(
        OpenApi.Description,
        "Saves github.identity before the runtime starts. Only the setup session of the one-time sign-in link in its browser, the local admin token, or the account of the operator's token can choose personal; any other caller gets HTTP 403 and nothing is saved. For personal, first checks that the account of the operator's token, from USINE_GITHUB_TOKEN or gh, can read and push to every registry repository; if it can't, returns AccessRefused with each repository and saves nothing. Otherwise makes the account the instance admin and the only member who can sign in, and gives the browser of the setup session a session cookie as that account. Refused with 409 while the runtime runs.",
      ),
    HttpApiEndpoint.post("manifest", "/api/setup/manifest", {
      payload: ManifestRequest,
      success: Schema.Struct({
        action: Schema.String,
        manifest: Schema.String,
        start: Schema.optionalKey(Schema.String),
      }),
      error: [SetupUnavailable, AppExists, AppReturnRefused, SignInRateLimited, ProgressUnwritable],
    })
      .annotate(OpenApi.Summary, "Prepare GitHub App creation")
      .annotate(
        OpenApi.Description,
        "Returns a GitHub form action and manifest with a ten-minute state cookie. With returnTo, open the returned start URL in a browser. This flow sets no cookie.",
      ),
    HttpApiEndpoint.get("appStart", "/api/setup/app/start", {
      query: Schema.Struct({ state: Schema.String }),
      success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/html" })),
      error: [SetupUnavailable],
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Continue GitHub App creation")
      .annotate(OpenApi.Description, "Shows the prepared GitHub manifest form for an app return."),
    HttpApiEndpoint.get("callback", "/api/setup/callback", {
      query: Schema.Struct({ state: Schema.String, code: Schema.String }),
      success: [
        HttpApiSchema.Empty(302),
        Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/html" })),
      ],
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Complete GitHub App creation")
      .annotate(
        OpenApi.Description,
        "Verifies the single-use state, exchanges GitHub's code and saves credentials. A state prepared without returnTo requires a matching browser cookie. With returnTo the result page sends the browser back to the client.",
      ),
    HttpApiEndpoint.post("restore", "/api/setup/restore", {
      payload: RestoreRequest,
      success: acknowledged,
      error: [...saveErrors, AppCredentialsInvalid],
    })
      .annotate(OpenApi.Summary, "Restore App credentials")
      .annotate(
        OpenApi.Description,
        "Saves credential JSON with mode 0600 when usable credentials are missing. Accepts legacy App ID and private key files with optional client and webhook fields.",
      ),
    HttpApiEndpoint.post("replaceApp", "/api/setup/replace-app", {
      success: acknowledged,
      error: [SetupUnavailable, RuntimeRunning, AppInEnvironment, AppSetAsideFailed],
    })
      .annotate(OpenApi.Summary, "Create another GitHub App")
      .annotate(
        OpenApi.Description,
        "Moves the saved App credentials aside so that setup creates a new App. Available in setup mode only. Renames .usine/github-app.json to .usine/github-app.replaced-<UTC time>.json with mode 0600 and removes the App creation marker, so the status is NoApp with replaced set to true. Refused with HTTP 409 while the runtime runs, or when USINE_GITHUB_APP_ID or USINE_GITHUB_PRIVATE_KEY is set.",
      ),
    HttpApiEndpoint.post("activate", "/api/setup/activate", {
      success: acknowledged,
      error: [SetupUnavailable, PersonalIdentityUnavailable, AppCredentialsUnusable],
    })
      .annotate(OpenApi.Summary, "Activate the configured instance")
      .annotate(
        OpenApi.Description,
        "Starts the runtime with saved credentials. Poll the runtime endpoint before navigating while the HTTP listener restarts.",
      ),
    HttpApiEndpoint.get("runtime", "/api/setup/runtime", {
      success: Schema.Struct({ ready: Schema.Boolean }),
      error: SetupUnavailable,
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Check runtime readiness")
      .annotate(OpenApi.Description, "Returns true when the instance serves the active runtime."),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(AuthenticationHttpPolicy);
