import type { SetupState } from "@usine/orchestrator/operator";
import type { InstanceDirectory } from "@usine/core/instance";
import type { RepositoryName } from "@usine/core/repository";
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
import type { AuthServices } from "../auth/http.ts";
import { authFailure, type AuthError, type TokenHash } from "../auth/model.ts";
import { randomSecret, secretHash } from "../auth/crypto.ts";
import { AppManifest, ManifestRequest, ManifestResponse } from "./model.ts";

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
  registry: Effect.Effect<ReadonlyArray<RepositoryName>>,
  auth: AuthServices,
  mode: "setup" | "runtime",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  const changed = yield* Deferred.make<void>();
  const lock = yield* Semaphore.make(1);
  const pending = new Map<TokenHash, number>();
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
    return { owners, repositories };
  });
  const marker = path.join(directory, ".usine/github-app-setup");
  const origin = auth.authentication.origin;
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
    if (Result.isSuccess(credentialsResult))
      return yield* authFailure(
        "This instance already has App credentials. Continue setup with the saved App.",
        409,
      );
  });
  const save = (secrets: GitHubAppSecrets) =>
    Effect.gen(function* () {
      // Import the signing key before replacing the file.
      yield* appLayer(secrets).pipe(
        Layer.build,
        Effect.scoped,
        Effect.mapError(() =>
          authFailure(
            "The private key cannot sign for this App. Generate a new RSA key in the App settings.",
            400,
          ),
        ),
      );
      yield* writeLocalSecrets(directory, secrets).pipe(
        Effect.provideContext(fileServices),
        Effect.mapError((error) => authFailure(error.message, 500)),
      );
    });
  const status = Effect.fn("Setup.status")(function* () {
    const loaded = yield* credentials.pipe(Effect.result);
    if (Result.isFailure(loaded)) {
      const found = yield* Effect.all([
        fs.exists(marker),
        fs.exists(path.join(directory, GITHUB_APP_SECRETS_PATH)),
      ]).pipe(
        Effect.mapError(() =>
          authFailure(
            "Could not inspect the setup files. Check the instance folder permissions.",
            500,
          ),
        ),
      );
      const appId = yield* Config.option(Config.String("USINE_GITHUB_APP_ID")).pipe(
        Effect.mapError(() => authFailure("Could not read the App ID setting.", 500)),
      );
      const owners = yield* registryOwners;
      const state: SetupState =
        found.some(Boolean) || Option.isSome(appId)
          ? { _tag: "MissingKey", message: loaded.failure.message, ...owners }
          : { _tag: "NoApp", ...owners };
      yield* Effect.logInfo("GitHub App setup needs credentials", { state: state._tag });
      return state;
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(inspectorLayer(loaded.success));
        const repositories = yield* registry;
        const report = yield* Context.get(context, GitHubAccessInspector).inspect(repositories);
        const { problems } = report;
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
          problems: problems.map(accessProblemKey),
          covered: report.covered.length,
        });
        return state;
      }),
    ).pipe(
      Effect.timeout("30 seconds"),
      Effect.tapError((error) =>
        Effect.logWarning("GitHub App setup inspection failed", {
          appId: loaded.success.appId,
          errorTag: error._tag,
        }),
      ),
      Effect.mapError(() =>
        authFailure(
          "Could not check the GitHub App. Check its key and permissions, then try again.",
          502,
        ),
      ),
    );
  });
  return {
    running: mode === "runtime",
    activate: Effect.gen(function* () {
      if (mode === "runtime") {
        yield* Effect.logInfo("GitHub App runtime is already active");
        return;
      }
      yield* credentials.pipe(Effect.mapError((error) => authFailure(error.message, 409)));
      yield* Effect.logInfo("GitHub App runtime activation requested");
      yield* Deferred.succeed(changed, undefined);
    }).pipe(Effect.withSpan("Setup.activate")),
    changed: Deferred.await(changed),
    status: status(),
    begin: Effect.fn("Setup.begin")((request: typeof ManifestRequest.Type) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* needsCredentials;
          yield* auth.authentication.limit("manifest");
          const now = yield* Clock.currentTimeMillis;
          for (const [key, expires] of pending) if (expires <= now) pending.delete(key);
          const state = Redacted.value(randomSecret());
          pending.set(secretHash(state), now + 10 * 60_000);
          yield* fs.makeDirectory(path.dirname(marker), { recursive: true }).pipe(
            Effect.andThen(fs.writeFileString(marker, "App creation started\n", { mode: 0o600 })),
            Effect.mapError(() =>
              authFailure(
                "Could not record setup progress. Check the instance folder permissions.",
                500,
              ),
            ),
          );
          const account = Option.match(request.organization, {
            onNone: () => "settings",
            onSome: (organization) => `organizations/${encodeURIComponent(organization)}/settings`,
          });
          yield* Effect.logInfo("GitHub App manifest prepared");
          const manifest = yield* Schema.encodeEffect(Schema.fromJsonString(AppManifest))({
            name: request.name,
            url: origin,
            public: false,
            redirect_url: `${origin}/api/setup/callback`,
            callback_urls: [`${origin}/api/auth/callback`],
            setup_url: `${origin}/setup`,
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
          return {
            state,
            action: `https://github.com/${account}/apps/new?state=${encodeURIComponent(state)}`,
            manifest: manifest,
          };
        }),
      ),
    ),
    exchange: Effect.fn("Setup.exchange")((state: string, code: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          const hash = secretHash(state);
          const expires = pending.get(hash);
          pending.delete(hash);
          if (expires === undefined || expires <= (yield* Clock.currentTimeMillis))
            return yield* authFailure(
              "App creation expired or was already completed. Open setup to continue.",
              400,
            );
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
              Effect.mapError(() =>
                authFailure(
                  "GitHub could not complete App creation. Return to setup to recover the App or create another.",
                  502,
                ),
              ),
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
    restore: Effect.fn("Setup.restore")((source: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* needsCredentials;
          const secrets = yield* Schema.decodeEffect(GitHubAppSecretsFromJson)(source, {
            onExcessProperty: "error",
          }).pipe(
            Effect.mapError(() =>
              authFailure(
                "Expected credential JSON with app_id and private_key, plus optional client_id, client_secret, and webhook_secret.",
                400,
              ),
            ),
          );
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
    readonly activate: Effect.Effect<void, AuthError>;
    readonly changed: Effect.Effect<void>;
    readonly status: Effect.Effect<SetupState, AuthError>;
    readonly begin: (
      request: typeof ManifestRequest.Type,
    ) => Effect.Effect<
      { readonly state: string; readonly action: string; readonly manifest: string },
      AuthError
    >;
    readonly exchange: (state: string, code: string) => Effect.Effect<void, AuthError>;
    readonly restore: (source: string) => Effect.Effect<void, AuthError>;
  }
>()("@usine/server/setup/control/Setup") {
  /**
   * Provides setup for the instance in `directory`. Before the App exists, `status` looks up the
   * owners of the `registry` repositories on GitHub without credentials.
   */
  static readonly layer = (
    directory: InstanceDirectory,
    registry: Effect.Effect<ReadonlyArray<RepositoryName>>,
    auth: AuthServices,
    mode: "setup" | "runtime",
  ) => Layer.effect(Setup, makeSetup(directory, registry, auth, mode));
}
