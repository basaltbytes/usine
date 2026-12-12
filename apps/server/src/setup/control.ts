import {
  accessProblemEntry,
  ConfigurationEditor,
  gitHubAccountView,
} from "@usine/orchestrator/operator";
import type { PersonalOption, SetupIdentityOutcome, SetupState } from "@usine/api/setup";
import { ConfigurationEntityRequest } from "@usine/api/configuration";
import { ConfigurationEntityId } from "@usine/config/configuration";
import { personalIdentityRefusal } from "@usine/config/factory";
import { administratorPermissions, RequestPermissions } from "@usine/core/access";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import type { InstanceDirectory } from "@usine/core/instance";
import { ActingMember, localActor, type OperatorActor, requestActor } from "@usine/core/operator";
import type { RepositoryName } from "@usine/core/repository";
import type { WorkerKind, WorkerName } from "@usine/core/worker";
import { type GitHubError, GitHubIdentity } from "@usine/github/identity";
import { type GitHubAccount, readAccount, repositoryOwners } from "@usine/github/account";
import {
  type AccessReport,
  GitHubAccessInspector,
  accessProblemKey,
  problemRepositories,
} from "@usine/github/diagnosis";
import {
  AppCredentials,
  GitHubApp,
  GitHubCredentials,
  APP_REPOSITORY_PERMISSIONS,
} from "@usine/github/github-app";
import {
  GITHUB_APP_SECRETS_PATH,
  GitHubAppSecrets,
  GitHubAppSecretsFromJson,
  loadLocalCredentials,
  writeLocalSecrets,
} from "@usine/github/local-secrets";
import {
  Array as Arr,
  Clock,
  Context,
  Config,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { Access, IssuedToken } from "../auth/authentication.ts";
import type { AuthServices } from "../auth/http.ts";
import type { GitHubUser, GitHubUserId, TokenHash } from "../auth/model.ts";
import {
  AccessCheckFailed,
  AppCheckFailed,
  AppCreationExpired,
  AppCreationFailed,
  AppCredentialsInvalid,
  AppCredentialsUnusable,
  AppCredentialsUnwritable,
  AppExists,
  AppInEnvironment,
  AppSetAsideFailed,
  type ConfigurationMissing,
  type LoginTaken,
  type MemberExists,
  type NoPersonalIdentity,
  type NotAMember,
  PersonalIdentityCaller,
  PersonalIdentityRefused,
  PersonalIdentityUnavailable,
  PrivateKeyUnusable,
  ProgressUnwritable,
  RuntimeRunning,
  type SetupCompleted,
  SetupFilesUnreadable,
  type SignInRateLimited,
  type StoreFailed,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { configurationRefusal } from "../configuration/http.ts";
import { randomSecret, secretHash } from "../auth/crypto.ts";
import { personalAccount, personalFailure } from "../github-identity.ts";
import { WebRoutes } from "@usine/api/web";
import type { ManifestRequest } from "@usine/api/setup";
import { AppManifest, ManifestResponse } from "./model.ts";
import { SETUP_MARKER_PATH, hasReplacedApp, setAsideApp } from "./replace-app.ts";

/** What setup reads from the instance configuration. */
export interface SetupConfiguration {
  readonly repos: ReadonlyArray<{ readonly name: RepositoryName }>;
  readonly workers: ReadonlyArray<{ readonly name: WorkerName; readonly kind: WorkerKind }>;
  readonly github: { readonly identity: GitHubIdentityKind };
}

/** The outcome of choosing the GitHub identity, and the session of a personal identity's account. */
export interface IdentityChoice {
  readonly outcome: SetupIdentityOutcome;
  /** The browser session that signs the setup session's browser in as the account. */
  readonly session: Option.Option<IssuedToken>;
}

/** The credential of a request to setup, as the auth guard admitted it. */
export interface SetupCaller {
  readonly credential: Option.Option<Access["credential"]>;
  /** The member whose credential it is. */
  readonly member: Option.Option<GitHubUserId>;
  /** Whether the request sent its credential in the `Authorization` header, not the cookie. */
  readonly bearer: boolean;
}

/**
 * Returns whether `caller` may make `user`, the account of the operator's token, the instance
 * admin, and whether its browser then gets a session as `user`. Only the operator may: the setup
 * session of the one-time link in its browser, which gets the session; the local admin token from
 * the instance folder; and `user` itself. Fails with 403 for any other caller, such as another
 * member, who would otherwise act as `user`, with `setup.personal_identity_caller`.
 */
const personalSignIn = Effect.fn("Setup.personalSignIn")(function* (
  caller: SetupCaller,
  user: GitHubUser,
) {
  const credential = Option.getOrUndefined(caller.credential);
  yield* Effect.annotateCurrentSpan({ credential, bearer: caller.bearer, login: user.login });
  if (credential === "bootstrap" && !caller.bearer) return true;
  if (credential === "local") return false;
  if (credential === "member" && Option.exists(caller.member, (id) => id === user.id)) return false;
  yield* Effect.logWarning(
    "Setup refused a personal identity: the caller is neither the setup session nor its account",
    { credential, bearer: caller.bearer, login: user.login },
  );
  return yield* apiError(PersonalIdentityCaller, { login: user.login });
});

/** The settings entity, which holds the `github` block. */
const SETTINGS = ConfigurationEntityRequest.make({
  kind: "settings",
  identifier: ConfigurationEntityId.make("instance"),
});

/** The longest that setup waits for the token and the account of a personal identity. */
const PERSONAL_TIMEOUT = "30 seconds";

type PersonalReady = Extract<PersonalOption, { readonly _tag: "PersonalReady" }>;
type PersonalUnavailable = Extract<PersonalOption, { readonly _tag: "PersonalUnavailable" }>;

/** Returns `value` as a JSON object, or an empty object for anything else. */
const jsonObject = (value: Schema.Json | undefined): Schema.JsonObject =>
  Option.getOrElse(Schema.decodeUnknownOption(Schema.JsonObject)(value), () => ({}));

/** Why setup couldn't save App credentials. */
type SaveRefusal = PrivateKeyUnusable | AppCredentialsUnwritable;

/** How long setup keeps an owner lookup that found no user or organization. */
const UNSETTLED_ACCOUNT_MILLIS = 10 * 60_000;

/**
 * Whether `report` stops setup: a problem affects every repository, or `registry` has
 * repositories and the installation covers none of them. Other problems are warnings.
 */
const stopsSetup = (report: AccessReport, registry: ReadonlyArray<RepositoryName>): boolean =>
  report.problems.some((problem) => problemRepositories(problem).length === 0) ||
  (registry.length > 0 && report.covered.length === 0);

const makeSetup = Effect.fn("Setup.make")(function* (
  directory: InstanceDirectory,
  configuration: Effect.Effect<SetupConfiguration>,
  auth: AuthServices,
  mode: "setup" | "runtime",
  personal: Layer.Layer<GitHubIdentity, GitHubError>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  const editor = yield* ConfigurationEditor;
  const registry = Effect.map(configuration, ({ repos }) => repos.map(({ name }) => name));
  const changed = yield* Deferred.make<void>();
  const lock = yield* Semaphore.make(1);
  const pending = new Map<TokenHash, PreparedManifest>();
  const accounts = yield* Ref.make<
    ReadonlyMap<string, { readonly account: GitHubAccount; readonly readAt: number }>
  >(new Map());
  /** Reads `login` once per process, or again after 10 minutes if it was missing or unreadable. */
  const ownerAccount = Effect.fn("Setup.ownerAccount")(function* (login: string) {
    const key = login.toLowerCase();
    const now = yield* Clock.currentTimeMillis;
    const cached = (yield* Ref.get(accounts)).get(key);
    if (
      cached !== undefined &&
      (cached.account.type === "User" ||
        cached.account.type === "Organization" ||
        now - cached.readAt < UNSETTLED_ACCOUNT_MILLIS)
    )
      return cached.account;
    const account = yield* readAccount(login, Option.none()).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );
    yield* Ref.update(accounts, (current) => new Map(current).set(key, { account, readAt: now }));
    return account;
  });
  const registryOwners = Effect.gen(function* () {
    const repositories = yield* registry;
    const owners = yield* Effect.forEach(repositoryOwners(repositories), ownerAccount, {
      concurrency: 4,
    });
    yield* Effect.logInfo("GitHub App setup read the registry owners", {
      logins: owners.map(({ login }) => login),
      types: owners.map(({ type }) => type),
    });
    return { owners: owners.map(gitHubAccountView), repositories };
  });
  const marker = path.join(directory, SETUP_MARKER_PATH);
  const origin = auth.authentication.origin;
  const uiUrl = Option.getOrElse(auth.authentication.uiUrl, () => origin);
  const fileServices = Context.make(FileSystem.FileSystem, fs).pipe(Context.add(Path.Path, path));
  const credentials = loadLocalCredentials(directory).pipe(Effect.provideContext(fileServices));
  const appLayer = (value: Pick<GitHubCredentials["Service"], "appId" | "privateKey">) =>
    GitHubApp.layer.pipe(
      Layer.provide(Layer.succeed(GitHubCredentials, AppCredentials.make(value))),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    );
  const inspectorLayer = (value: Pick<GitHubCredentials["Service"], "appId" | "privateKey">) =>
    GitHubAccessInspector.appLayer.pipe(
      Layer.provide(Layer.succeed(GitHubCredentials, AppCredentials.make(value))),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    );
  const needsCredentials = Effect.gen(function* () {
    const credentialsResult = yield* credentials.pipe(Effect.result);
    if (Result.isSuccess(credentialsResult)) return yield* apiError(AppExists, {});
  });
  const save = (secrets: GitHubAppSecrets) =>
    Effect.gen(function* () {
      // Import the signing key before replacing the file.
      yield* appLayer(secrets).pipe(
        Layer.build,
        Effect.scoped,
        Effect.mapError(() => apiError(PrivateKeyUnusable, {})),
      );
      yield* writeLocalSecrets(directory, secrets).pipe(
        Effect.provideContext(fileServices),
        Effect.mapError((error) => apiError(AppCredentialsUnwritable, { detail: error.message })),
      );
    });
  /**
   * Builds the personal identity from the operator's token in the current scope, and reads its
   * account. Fails with what to tell the operator when usine can't use the token.
   */
  const buildPersonal = Effect.gen(function* () {
    const identity = yield* Layer.build(personal).pipe(
      Effect.map((context) => Context.get(context, GitHubIdentity)),
      Effect.timeout(PERSONAL_TIMEOUT),
      Effect.mapError((error) =>
        error._tag === "TimeoutError"
          ? `GitHub didn't answer within ${PERSONAL_TIMEOUT}. Check the network connection.`
          : personalFailure(error),
      ),
    );
    const writer = yield* identity.writer.pipe(Effect.mapError(personalFailure));
    if (writer._tag !== "PersonalWriter")
      return yield* Effect.die(new Error("A personal identity wrote as a GitHub App"));
    const user = yield* personalAccount(identity).pipe(Effect.mapError(({ message }) => message));
    const ready: PersonalReady = {
      _tag: "PersonalReady",
      login: writer.account.login,
      source: writer.source,
      workflows: writer.workflows,
    };
    return { identity, user, ready };
  }).pipe(
    Effect.tapError((message) =>
      Effect.logInfo("Setup can't act on GitHub with a personal identity", { message }),
    ),
    Effect.mapError((message): PersonalUnavailable => ({ _tag: "PersonalUnavailable", message })),
    Effect.withSpan("Setup.buildPersonal"),
  );
  /** Returns whether the instance can act on GitHub as the account of the operator's token. */
  const personalOption = Effect.fn("Setup.personalOption")(function* (
    workers: SetupConfiguration["workers"],
  ) {
    const remote = workers.find(({ kind }) => kind !== "local");
    if (remote !== undefined) {
      yield* Effect.logInfo("Setup offers no personal identity: a worker isn't local", {
        worker: remote.name,
        kind: remote.kind,
      });
      const notLocal: PersonalOption = {
        _tag: "PersonalNotLocal",
        worker: remote.name,
        kind: remote.kind,
      };
      return notLocal;
    }
    return yield* Effect.scoped(buildPersonal).pipe(
      Effect.map(({ ready }): PersonalOption => ready),
      Effect.catch((unavailable) => Effect.succeed<PersonalOption>(unavailable)),
    );
  });
  /**
   * Returns the setup state of a personal identity: why usine can't use the token, the account to
   * sign in, or, once that account is signed in, the state of the registry.
   */
  const personalStatus = Effect.fn("Setup.personalStatus")(function* () {
    const read = yield* Effect.scoped(buildPersonal).pipe(Effect.result);
    if (Result.isFailure(read)) return read.failure satisfies SetupState;
    const { user, ready } = read.success;
    yield* Effect.annotateCurrentSpan({ login: user.login });
    const sole = yield* auth.authentication.soleMember;
    if (!Option.exists(sole, ({ id }) => id === user.id)) {
      yield* Effect.logInfo("Setup waits for the account of the personal identity to sign in", {
        login: user.login,
      });
      return ready satisfies SetupState;
    }
    const repositories = yield* registry;
    const state: SetupState =
      repositories.length > 0
        ? { _tag: "Ready", problems: [] }
        : {
            _tag: "Repositories",
            signIn: false,
            github: yield* auth.authentication.githubAvailable,
            problems: [],
          };
    yield* Effect.logInfo("Setup read the personal identity", {
      login: user.login,
      state: state._tag,
    });
    return state;
  });
  /** Saves `identity` as `github.identity` in the settings entity, as `actor`. */
  const saveIdentity = Effect.fn("Setup.saveIdentity")(
    function* (identity: GitHubIdentityKind, actor: OperatorActor) {
      const entity = yield* editor.entity(SETTINGS);
      const value = jsonObject(entity.value);
      const github = jsonObject(value["github"]);
      if (github["identity"] === identity) {
        yield* Effect.logInfo("Setup kept the GitHub identity", { identity });
        return;
      }
      yield* editor.replace(SETTINGS, {
        value: { ...value, github: { ...github, identity } },
        expected: entity.number,
        message:
          identity === "personal"
            ? `Act on GitHub as ${actor} in setup`
            : "Act on GitHub as a GitHub App in setup",
      });
      yield* Effect.logInfo("Setup saved the GitHub identity", { identity, actor });
    },
    (effect, identity, actor) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Setup could not save the GitHub identity", {
            identity,
            errorTag: error._tag,
          }),
        ),
        Effect.mapError((error) => configurationRefusal(error, "setup.identity")),
        // The auth guard already admitted the request as setup.
        Effect.provideService(RequestPermissions, administratorPermissions),
        Effect.provideService(ActingMember, Option.some(actor)),
      ),
  );
  /**
   * Checks every registry repository with the personal identity. When the account can use them
   * all, saves the identity, makes the account the only member who can sign in, and opens a
   * session for it in the browser of the setup session. Refuses a `caller` other than the
   * operator before it checks repository access or saves anything.
   */
  const choosePersonal = Effect.fn("Setup.choosePersonal")(function* (
    config: SetupConfiguration,
    caller: SetupCaller,
  ) {
    const refusal = personalIdentityRefusal({ ...config, github: { identity: "personal" } });
    if (Option.isSome(refusal)) {
      yield* Effect.logInfo("Setup refused a personal identity", { reason: refusal.value });
      const remote = config.workers.find(({ kind }) => kind !== "local");
      return yield* apiError(PersonalIdentityRefused, {
        reason: remote === undefined ? "webhooks" : "remote_worker",
        worker: remote?.name ?? "",
        kind: remote?.kind ?? "",
      });
    }
    const { identity, user } = yield* buildPersonal.pipe(
      Effect.mapError(({ message }) => apiError(PersonalIdentityUnavailable, { detail: message })),
    );
    yield* Effect.annotateCurrentSpan({ login: user.login });
    const signIn = yield* personalSignIn(caller, user);
    const access = yield* identity.repositoryAccess(config.repos.map(({ name }) => name)).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Setup could not check the access of the personal identity", {
          login: user.login,
          errorTag: error._tag,
          message: error.message,
        }),
      ),
      Effect.mapError((error) => apiError(AccessCheckFailed, { detail: error.message })),
    );
    const refused = access.flatMap((result) =>
      result._tag === "RepositoryUnreachableError"
        ? [{ repository: result.repository, message: result.message }]
        : [],
    );
    if (Arr.isReadonlyArrayNonEmpty(refused)) {
      yield* Effect.logInfo("Setup kept the GitHub identity: the account can't use repositories", {
        login: user.login,
        repositories: refused.map(({ repository }) => repository),
      });
      const choice: IdentityChoice = {
        outcome: { _tag: "AccessRefused", repositories: refused },
        session: Option.none(),
      };
      return choice;
    }
    yield* saveIdentity("personal", user.login);
    yield* auth.authentication.setSoleMember(Option.some(user));
    // Only the browser of the setup session gets a session as the account; the others keep theirs.
    const session = signIn
      ? yield* Effect.asSome(auth.authentication.soleMemberSession)
      : Option.none<IssuedToken>();
    const choice: IdentityChoice = { outcome: { _tag: "Saved" }, session };
    return choice;
  }, Effect.scoped);
  const status = Effect.fn("Setup.status")(function* () {
    const config = yield* configuration;
    if (config.github.identity === "personal") return yield* personalStatus();
    const loaded = yield* credentials.pipe(Effect.result);
    if (Result.isFailure(loaded)) {
      const found = yield* Effect.all([
        fs.exists(marker),
        fs.exists(path.join(directory, GITHUB_APP_SECRETS_PATH)),
      ]).pipe(Effect.mapError(() => apiError(SetupFilesUnreadable, { part: "files" })));
      const appId = yield* Config.option(Config.String("USINE_GITHUB_APP_ID")).pipe(
        Effect.mapError(() => apiError(SetupFilesUnreadable, { part: "app_id" })),
      );
      const owners = yield* registryOwners;
      if (found.some(Boolean) || Option.isSome(appId)) {
        yield* Effect.logInfo("GitHub App setup needs credentials", { state: "MissingKey" });
        const missing: SetupState = {
          _tag: "MissingKey",
          message: loaded.failure.message,
          ...owners,
        };
        return missing;
      }
      const personal = yield* personalOption(config.workers);
      const replaced = yield* hasReplacedApp(directory).pipe(Effect.provideContext(fileServices));
      yield* Effect.logInfo("Setup offers a personal identity or a new GitHub App", {
        state: "NoApp",
        personal: personal._tag,
        replaced,
      });
      const choice: SetupState = { _tag: "NoApp", ...owners, personal, replaced };
      return choice;
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(inspectorLayer(loaded.success));
        const repositories = yield* registry;
        const report = yield* Context.get(context, GitHubAccessInspector).inspect(repositories);
        const problems = Arr.map(report.problems, accessProblemEntry);
        const signIn = (yield* auth.store.members).length === 0;
        const state: SetupState =
          stopsSetup(report, repositories) && Arr.isReadonlyArrayNonEmpty(problems)
            ? { _tag: "NeedsInstallation", problems }
            : !signIn && repositories.length > 0
              ? { _tag: "Ready", problems }
              : { _tag: "Repositories", signIn, github: yield* auth.github.available, problems };
        yield* Effect.logInfo("GitHub App setup inspected access", {
          appId: loaded.success.appId,
          state: state._tag,
          problems: report.problems.map(accessProblemKey),
          covered: report.covered.length,
        });
        return state;
      }),
    ).pipe(
      Effect.timeout("30 seconds"),
      Effect.tapError((error) =>
        Effect.logWarning("GitHub App setup inspection failed", {
          appId: loaded.success.appId,
          errorTag: "_tag" in error ? error._tag : error.code,
        }),
      ),
      Effect.mapError(() => apiError(AppCheckFailed, {})),
    );
  });
  return {
    running: mode === "runtime",
    activate: Effect.gen(function* () {
      if (mode === "runtime") {
        yield* Effect.logInfo("The runtime is already active");
        return;
      }
      const { identity } = (yield* configuration).github;
      yield* Effect.annotateCurrentSpan({ identity });
      if (identity === "personal")
        yield* Effect.scoped(buildPersonal).pipe(
          Effect.mapError(({ message }) =>
            apiError(PersonalIdentityUnavailable, { detail: message }),
          ),
        );
      else
        yield* credentials.pipe(
          Effect.mapError((error) => apiError(AppCredentialsUnusable, { detail: error.message })),
        );
      yield* Effect.logInfo("Runtime activation requested", { identity });
      yield* Deferred.succeed(changed, undefined);
    }).pipe(Effect.withSpan("Setup.activate")),
    changed: Deferred.await(changed),
    status: status(),
    chooseIdentity: Effect.fn("Setup.chooseIdentity")(
      (identity: GitHubIdentityKind, caller: SetupCaller) =>
        lock.withPermit(
          Effect.gen(function* () {
            yield* Effect.annotateCurrentSpan({ identity });
            if (mode === "runtime") {
              yield* Effect.logInfo("Setup refused to change the GitHub identity of the runtime", {
                identity,
              });
              return yield* apiError(RuntimeRunning, { action: "identity" });
            }
            const config = yield* configuration;
            if (identity === "personal") return yield* choosePersonal(config, caller);
            const actor = yield* requestActor(Option.some(localActor));
            yield* saveIdentity(
              "app",
              Option.getOrElse(actor, () => localActor),
            );
            // A personal identity chosen earlier made its account the only one that can sign in.
            const sole = yield* auth.authentication.soleMember;
            if (Option.isSome(sole)) yield* auth.authentication.setSoleMember(Option.none());
            const choice: IdentityChoice = { outcome: { _tag: "Saved" }, session: Option.none() };
            return choice;
          }),
        ),
    ),
    prepared: Effect.fn("Setup.prepared")(function* (state: string) {
      const entry = pending.get(secretHash(state));
      if (entry === undefined || entry.expires <= (yield* Clock.currentTimeMillis))
        return Option.none<PreparedManifest>();
      return Option.some(entry);
    }),
    begin: Effect.fn("Setup.begin")((request: typeof ManifestRequest.Type) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* needsCredentials;
          yield* auth.authentication.limit("manifest");
          const now = yield* Clock.currentTimeMillis;
          for (const [key, { expires }] of pending) if (expires <= now) pending.delete(key);
          const state = Redacted.value(randomSecret());

          yield* fs.makeDirectory(path.dirname(marker), { recursive: true }).pipe(
            Effect.andThen(fs.writeFileString(marker, "App creation started\n", { mode: 0o600 })),
            Effect.mapError(() => apiError(ProgressUnwritable, {})),
          );
          const account = Option.match(request.organization, {
            onNone: () => "settings",
            onSome: (organization) => `organizations/${encodeURIComponent(organization)}/settings`,
          });
          yield* Effect.logInfo("GitHub App manifest prepared");
          const manifest = yield* Schema.encodeEffect(Schema.fromJsonString(AppManifest))({
            name: request.name,
            url: uiUrl,
            public: false,
            redirect_url: `${origin}/api/setup/callback`,
            callback_urls: [`${origin}/api/auth/callback`],
            setup_url: uiUrl + WebRoutes.setup({}),
            hook_attributes: {
              active: true,
              url:
                new URL(origin).protocol === "https:"
                  ? `${origin}/webhooks/github`
                  : "https://usine.invalid/webhooks/github",
            },
            default_permissions: APP_REPOSITORY_PERMISSIONS,
            default_events: [
              "issues",
              "issue_comment",
              "pull_request",
              "pull_request_review",
              "pull_request_review_comment",
              "push",
              "check_suite",
            ],
          }).pipe(Effect.orDie);
          const action = `https://github.com/${account}/apps/new?state=${encodeURIComponent(state)}`;
          pending.set(secretHash(state), {
            action,
            manifest,
            name: request.name,
            expires: now + 600000,
            returnTo: Option.fromUndefinedOr(request.returnTo),
          });
          return { state, action, manifest };
        }),
      ),
    ),
    exchange: Effect.fn("Setup.exchange")((state: string, code: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          const hash = secretHash(state);
          const expires = pending.get(hash)?.expires;
          pending.delete(hash);
          if (expires === undefined || expires <= (yield* Clock.currentTimeMillis))
            return yield* apiError(AppCreationExpired, {});
          yield* needsCredentials;
          const converted = yield* HttpClient.filterStatusOk(client)
            .execute(
              HttpClientRequest.post(
                `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
              ).pipe(
                HttpClientRequest.setHeaders({
                  accept: "application/vnd.github+json",
                  "user-agent": "usine",
                }),
              ),
            )
            .pipe(
              Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
              Effect.flatMap(HttpClientResponse.schemaBodyJson(ManifestResponse)),
              Effect.timeout("20 seconds"),
              Effect.tapError((error) =>
                Effect.logWarning("GitHub App manifest conversion failed", {
                  errorTag: error._tag,
                }),
              ),
              Effect.mapError(() => apiError(AppCreationFailed, {})),
            );
          yield* save(
            GitHubAppSecrets.make({
              appId: converted.appId,
              privateKey: converted.privateKey,
              clientId: Option.some(converted.clientId),
              clientSecret: Option.some(converted.clientSecret),
              webhookSecret: Option.some(converted.webhookSecret),
            }),
          );
          yield* Effect.logInfo("GitHub App manifest exchanged", { appId: converted.appId });
        }),
      ),
    ),
    replaceApp: lock
      .withPermit(
        Effect.gen(function* () {
          if (mode === "runtime") {
            yield* Effect.logInfo("Setup refused to replace the GitHub App of the runtime");
            return yield* apiError(RuntimeRunning, { action: "replace_app" });
          }
          const moved = yield* setAsideApp(directory).pipe(
            Effect.provideContext(fileServices),
            Effect.mapError(({ reason, message, variables }) =>
              reason === "environment"
                ? apiError(AppInEnvironment, {
                    variables: variables.join(" and "),
                    count: variables.length,
                  })
                : apiError(AppSetAsideFailed, { detail: message }),
            ),
          );
          // Another request set the App aside first: setup already offers a new App.
          if (Option.isNone(moved))
            yield* Effect.logInfo("Setup found no GitHub App credentials to set aside");
        }),
      )
      .pipe(Effect.withSpan("Setup.replaceApp")),
    restore: Effect.fn("Setup.restore")((source: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* needsCredentials;
          const secrets = yield* Schema.decodeEffect(GitHubAppSecretsFromJson)(source, {
            onExcessProperty: "error",
          }).pipe(Effect.mapError(() => apiError(AppCredentialsInvalid, {})));
          yield* save(secrets);
          yield* Effect.logInfo("GitHub App credentials restored", { appId: secrets.appId });
        }),
      ),
    ),
  };
});
export class Setup extends Context.Service<
  Setup,
  {
    readonly running: boolean;
    /**
     * Starts the runtime, once the App credentials load or, for a personal identity, once usine
     * can use the operator's token.
     */
    readonly activate: Effect.Effect<void, PersonalIdentityUnavailable | AppCredentialsUnusable>;
    readonly changed: Effect.Effect<void>;
    readonly status: Effect.Effect<SetupState, SetupFilesUnreadable | AppCheckFailed | StoreFailed>;
    /**
     * Saves how the instance acts on GitHub, before the runtime starts. A personal identity is
     * refused with `setup.personal_identity_caller` to a `caller` other than the setup session in a
     * browser, the local admin token, or the account of the operator's token. Then setup checks
     * that the account can use every registry repository, and saves nothing when it can't;
     * otherwise it makes that account the only member who can sign in, and returns a session as
     * that account for the browser of the setup session. Fails with `setup.runtime_running` while
     * the runtime runs.
     */
    readonly chooseIdentity: (
      identity: GitHubIdentityKind,
      caller: SetupCaller,
    ) => Effect.Effect<
      IdentityChoice,
      | RuntimeRunning
      | PersonalIdentityRefused
      | PersonalIdentityUnavailable
      | PersonalIdentityCaller
      | AccessCheckFailed
      | ReturnType<typeof configurationRefusal>
      | StoreFailed
      | NotAMember
      | MemberExists
      | SetupCompleted
      | LoginTaken
      | ConfigurationMissing
      | NoPersonalIdentity
    >;
    readonly prepared: (state: string) => Effect.Effect<Option.Option<PreparedManifest>>;
    readonly begin: (
      request: typeof ManifestRequest.Type,
    ) => Effect.Effect<
      { readonly state: string; readonly action: string; readonly manifest: string },
      AppExists | SignInRateLimited | ProgressUnwritable
    >;
    readonly exchange: (
      state: string,
      code: string,
    ) => Effect.Effect<void, AppCreationExpired | AppCreationFailed | AppExists | SaveRefusal>;
    /**
     * Moves the saved App credentials to a backup file in `.usine` and removes the App creation
     * marker, so that `status` offers a new App. Fails with `setup.runtime_running` while the
     * runtime runs, and with `setup.app_in_environment` when `USINE_GITHUB_APP_ID` or
     * `USINE_GITHUB_PRIVATE_KEY` sets the App.
     */
    readonly replaceApp: Effect.Effect<void, RuntimeRunning | AppInEnvironment | AppSetAsideFailed>;
    readonly restore: (
      source: string,
    ) => Effect.Effect<void, AppExists | AppCredentialsInvalid | SaveRefusal>;
  }
>()("@usine/server/setup/control/Setup") {
  /**
   * Provides setup for the instance in `directory`, whose configuration `configuration` reads.
   * Before the App exists, `status` looks up the owners of the registry repositories on GitHub
   * without credentials, and builds `personal` to offer the operator's own account.
   */
  static readonly layer = (
    directory: InstanceDirectory,
    configuration: Effect.Effect<SetupConfiguration>,
    auth: AuthServices,
    mode: "setup" | "runtime",
    personal: Layer.Layer<GitHubIdentity, GitHubError>,
  ) => Layer.effect(Setup, makeSetup(directory, configuration, auth, mode, personal));
}

interface PreparedManifest {
  readonly name: string;
  readonly action: string;
  readonly manifest: string;
  readonly expires: number;
  readonly returnTo: Option.Option<string>;
}
