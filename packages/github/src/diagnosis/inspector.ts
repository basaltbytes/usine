import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  SynchronizedRef,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubAccount, readAccount, repositoryOwners } from "../account.ts";
import { type AppAuthenticationError, GitHubCredentials } from "../credentials.ts";
import type {
  GitHubApiError,
  GitHubOperation,
  GitHubRateLimitError,
  InvalidGitHubResponseError,
} from "../error.ts";
import {
  API_ROOT,
  authorized,
  invalidResponse,
  nextPageUrl,
  statusError,
  transportError,
  withGitHubReason,
} from "../http.ts";
import { AppSlug, InstallationId } from "../installation.ts";
import { appJwtSigner } from "../jwt.ts";
import { type AccessFacts, type RepositoryProbe, classifyAccess } from "./classify.ts";
import { AccessReport, AppCredentialsRejected, AppIdentity, accessProblemKey } from "./problem.ts";

/** The most registry repositories probed in one check. */
const MAX_PROBES = 20;
/** The most pages of 100 installation repositories read in one check. */
const MAX_REPOSITORY_PAGES = 100;
/** The most account lookups or repository probes in flight at once. */
const IN_FLIGHT = 4;
const TOKEN_MAX_LIFETIME_MS = 60 * 60 * 1_000;
/** The remaining token lifetime below which the next check mints a new token, in milliseconds. */
const TOKEN_RENEWAL_MARGIN_MS = 5 * 60 * 1_000;
/** How long a `Missing` or `Unknown` account type is kept before it's read again, in milliseconds. */
const UNRESOLVED_ACCOUNT_MS = 10 * 60 * 1_000;

const Account = Schema.Struct({ login: Schema.NonEmptyString, type: Schema.String });

const AppResponse = Schema.Struct({
  slug: AppSlug,
  owner: Account,
  permissions: Schema.Record(Schema.String, Schema.String),
});

const InstallationsResponse = Schema.Array(
  Schema.Struct({
    id: InstallationId,
    account: Account,
    repositorySelection: Schema.Literals(["all", "selected"]),
    permissions: Schema.Record(Schema.String, Schema.String),
    suspendedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    suspendedBy: Schema.NullOr(Schema.Struct({ login: Schema.NonEmptyString })),
    htmlUrl: Schema.NonEmptyString,
  }).pipe(
    Schema.encodeKeys({
      repositorySelection: "repository_selection",
      suspendedAt: "suspended_at",
      suspendedBy: "suspended_by",
      htmlUrl: "html_url",
    }),
  ),
);

const InstallationRequestsResponse = Schema.Array(
  Schema.Struct({
    account: Account,
    requester: Schema.Struct({ login: Schema.NonEmptyString }),
    createdAt: Schema.DateTimeUtcFromString,
  }).pipe(Schema.encodeKeys({ createdAt: "created_at" })),
);

const TokenResponse = Schema.Struct({
  token: Schema.NonEmptyString,
  expiresAt: Schema.DateTimeUtcFromString,
}).pipe(Schema.encodeKeys({ expiresAt: "expires_at" }));

const RepositoryResponse = Schema.Struct({ name: RepositoryName }).pipe(
  Schema.encodeKeys({ name: "full_name" }),
);

const RepositoriesResponse = Schema.Struct({ repositories: Schema.Array(RepositoryResponse) });

const ErrorBody = Schema.Struct({ message: Schema.String });

interface CachedToken {
  readonly installationId: InstallationId;
  readonly token: Redacted.Redacted<string>;
  /** Epoch milliseconds after which the next check mints a new token. */
  readonly renewAt: number;
}

interface CachedAccount {
  readonly account: GitHubAccount;
  /** Epoch milliseconds after which the account is read again. */
  readonly until: number;
}

const toAccount = ({ login, type }: typeof Account.Type): GitHubAccount =>
  type === "User" || type === "Organization"
    ? GitHubAccount.make({ login, type })
    : GitHubAccount.make({ login, type: "Unknown" });

const sameLogin = (left: string, right: string): boolean =>
  left.toLowerCase() === right.toLowerCase();

/** The errors of an access check that ends without a report. */
export type AccessInspectionError =
  | GitHubApiError
  | GitHubRateLimitError
  | InvalidGitHubResponseError;

/**
 * Checks what the GitHub App can reach: its credentials, its installations, and each registry
 * repository, and returns the problems found with their causes.
 */
export class GitHubAccessInspector extends Context.Service<
  GitHubAccessInspector,
  {
    /**
     * Reads the App, its installations, and each registry repository, and classifies them. A
     * `401` or `404` on `GET /app` is a report with `AppCredentialsRejected`, not a failure. A
     * failed request for the only installation's token or repositories fails the check, so a
     * transient error doesn't report repositories as missing.
     */
    readonly inspect: (
      registry: ReadonlyArray<RepositoryName>,
    ) => Effect.Effect<AccessReport, AccessInspectionError>;
  }
>()("@usine/github/diagnosis/inspector/GitHubAccessInspector") {
  /**
   * Inspects with the App's credentials. Imports the signing key during construction, which can
   * fail with `AppAuthenticationError`. Keeps the installation token until five minutes before it
   * expires, and account types for the layer's lifetime, or 10 minutes for `Missing` and
   * `Unknown`.
   */
  static readonly appLayer: Layer.Layer<
    GitHubAccessInspector,
    AppAuthenticationError,
    GitHubCredentials | HttpClient.HttpClient
  > = Layer.effect(
    GitHubAccessInspector,
    Effect.gen(function* () {
      const credentials = yield* GitHubCredentials;
      const sign = yield* appJwtSigner(credentials);
      const http = yield* HttpClient.HttpClient;
      // `fetch` follows redirects itself; this follows them for a client that returns them.
      const following = HttpClient.followRedirects(http, 5);
      const tokenRef = yield* SynchronizedRef.make(Option.none<CachedToken>());
      const accountsRef = yield* Ref.make(new Map<string, CachedAccount>());

      const send = (
        client: HttpClient.HttpClient,
        operation: GitHubOperation,
        request: HttpClientRequest.HttpClientRequest,
      ) =>
        client.execute(request).pipe(Effect.mapError((error) => transportError(operation, error)));

      const refuse = (
        operation: GitHubOperation,
        response: HttpClientResponse.HttpClientResponse,
      ): Effect.Effect<never, GitHubApiError | GitHubRateLimitError> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const failure = statusError(operation, response, now);
          if (failure._tag === "GitHubRateLimitError") return yield* failure;
          const explained = yield* withGitHubReason(failure, response);
          return yield* explained;
        });

      const decode = <S extends Schema.Codec<unknown, unknown, never, unknown>>(
        operation: GitHubOperation,
        response: HttpClientResponse.HttpClientResponse,
        schema: S,
      ): Effect.Effect<S["Type"], InvalidGitHubResponseError> =>
        HttpClientResponse.schemaBodyJson(schema)(response).pipe(
          Effect.mapError((error) => invalidResponse(operation, error.message)),
        );

      const fetchResponse = (
        operation: GitHubOperation,
        request: HttpClientRequest.HttpClientRequest,
      ) =>
        send(http, operation, request).pipe(
          Effect.filterOrElse(
            (response) => response.status >= 200 && response.status < 300,
            (response) => refuse(operation, response),
          ),
        );

      const fetchJson = <S extends Schema.Codec<unknown, unknown, never, unknown>>(
        operation: GitHubOperation,
        request: HttpClientRequest.HttpClientRequest,
        schema: S,
      ): Effect.Effect<S["Type"], AccessInspectionError> =>
        Effect.flatMap(fetchResponse(operation, request), (response) =>
          decode(operation, response, schema),
        );

      const installationToken = Effect.fn("GitHubAccessInspector.installationToken")(
        (installationId: InstallationId) =>
          SynchronizedRef.modifyEffect(tokenRef, (cached) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              if (
                Option.isSome(cached) &&
                cached.value.installationId === installationId &&
                cached.value.renewAt > now
              ) {
                const kept: [Redacted.Redacted<string>, Option.Option<CachedToken>] = [
                  cached.value.token,
                  cached,
                ];
                return kept;
              }
              const jwt = yield* sign();
              const minted = yield* fetchJson(
                "mint-installation-token",
                HttpClientRequest.post(
                  `${API_ROOT}/app/installations/${installationId}/access_tokens`,
                ).pipe(
                  HttpClientRequest.bodyJsonUnsafe({ permissions: { metadata: "read" } }),
                  authorized(jwt),
                ),
                TokenResponse,
              );
              const lifetime = Math.min(
                DateTime.toEpochMillis(minted.expiresAt) - now,
                TOKEN_MAX_LIFETIME_MS,
              );
              yield* Effect.logDebug("Minted a metadata token to inspect GitHub App access", {
                installationId,
                lifetimeMillis: lifetime,
              });
              const token = Redacted.make(minted.token);
              const stored: [Redacted.Redacted<string>, Option.Option<CachedToken>] = [
                token,
                Option.some({
                  installationId,
                  token,
                  renewAt: now + lifetime - TOKEN_RENEWAL_MARGIN_MS,
                }),
              ];
              return stored;
            }),
          ),
      );

      const listRepositories = Effect.fn("GitHubAccessInspector.listRepositories")(function* (
        token: Redacted.Redacted<string>,
      ) {
        const names: Array<RepositoryName> = [];
        let next = Option.some(`${API_ROOT}/installation/repositories?per_page=100`);
        for (let page = 0; page < MAX_REPOSITORY_PAGES && Option.isSome(next); page += 1) {
          const response = yield* fetchResponse(
            "list-installation-repositories",
            HttpClientRequest.get(next.value).pipe(authorized(token)),
          );
          const { repositories } = yield* decode(
            "list-installation-repositories",
            response,
            RepositoriesResponse,
          );
          names.push(...repositories.map(({ name }) => name));
          next = nextPageUrl(response.headers.link);
        }
        if (Option.isSome(next)) {
          yield* Effect.logWarning(
            "Stopped listing the installation's repositories at the page limit; repositories after it count as not covered",
            { repositories: names.length },
          );
        }
        return names;
      });

      const installationAccess = Effect.fn("GitHubAccessInspector.installationAccess")(function* (
        installationId: InstallationId,
      ) {
        yield* Effect.annotateCurrentSpan({ installationId });
        const token = yield* installationToken(installationId);
        const repositories = yield* listRepositories(token);
        return { token, repositories };
      });

      const ownerAccount = Effect.fn("GitHubAccessInspector.ownerAccount")(function* (
        login: string,
        token: Option.Option<Redacted.Redacted<string>>,
      ) {
        const key = login.toLowerCase();
        const now = yield* Clock.currentTimeMillis;
        const cached = (yield* Ref.get(accountsRef)).get(key);
        if (cached !== undefined && cached.until > now) return cached.account;
        const account = yield* readAccount(login, token).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        );
        const until =
          account.type === "User" || account.type === "Organization"
            ? Number.POSITIVE_INFINITY
            : now + UNRESOLVED_ACCOUNT_MS;
        yield* Ref.update(accountsRef, (accounts) =>
          new Map(accounts).set(key, { account, until }),
        );
        return account;
      });

      const probe = Effect.fn("GitHubAccessInspector.probe")(function* (
        repository: RepositoryName,
        token: Redacted.Redacted<string>,
      ) {
        yield* Effect.annotateCurrentSpan({ repository });
        const response = yield* send(
          following,
          "read-repository",
          HttpClientRequest.get(`${API_ROOT}/repos/${repository}`).pipe(authorized(token)),
        );
        if (response.status === 200) {
          const { name } = yield* decode("read-repository", response, RepositoryResponse);
          yield* Effect.logDebug("GitHub returned the repository", { repository, name });
          return { _tag: "Visible", name } satisfies RepositoryProbe;
        }
        const now = yield* Clock.currentTimeMillis;
        const failure = statusError("read-repository", response, now);
        if (failure._tag === "GitHubApiError" && response.status >= 400 && response.status < 500) {
          yield* Effect.logDebug("GitHub didn't return the repository", {
            repository,
            status: response.status,
          });
          return { _tag: "Invisible" } satisfies RepositoryProbe;
        }
        return yield* refuse("read-repository", response);
      });

      const probeUnlisted = Effect.fn("GitHubAccessInspector.probeUnlisted")(function* (
        registry: ReadonlyArray<RepositoryName>,
        listed: ReadonlyArray<RepositoryName>,
        token: Redacted.Redacted<string>,
      ) {
        const names = new Set(listed.map(canonicalRepositoryName));
        const unlisted = registry.filter(
          (repository) => !names.has(canonicalRepositoryName(repository)),
        );
        if (unlisted.length > MAX_PROBES) {
          yield* Effect.logInfo(
            "Probe limit reached; the other repositories that the installation doesn't list are classified without a probe",
            { probed: MAX_PROBES, unprobed: unlisted.length - MAX_PROBES },
          );
        }
        const probes = yield* Effect.forEach(
          unlisted.slice(0, MAX_PROBES),
          (repository) =>
            Effect.map(probe(repository, token), (result): [string, RepositoryProbe] => [
              canonicalRepositoryName(repository),
              result,
            ]),
          { concurrency: IN_FLIGHT },
        );
        return new Map(probes);
      });

      const report = Effect.fnUntraced(function* ({
        problems,
        covered,
      }: Pick<AccessReport, "problems" | "covered">) {
        const checkedAt = yield* DateTime.now;
        yield* Effect.logDebug("Inspected GitHub App access", {
          appId: credentials.appId,
          problems: problems.map((problem) => `${problem._tag} ${accessProblemKey(problem)}`),
          covered: covered.length,
        });
        return AccessReport.make({ checkedAt, problems, covered });
      });

      const inspect = Effect.fn("GitHubAccessInspector.inspect")(function* (
        registry: ReadonlyArray<RepositoryName>,
      ) {
        yield* Effect.annotateCurrentSpan({
          appId: credentials.appId,
          repositories: registry.length,
        });
        const jwt = yield* sign();
        const appResponse = yield* send(
          http,
          "read-app",
          HttpClientRequest.get(`${API_ROOT}/app`).pipe(authorized(jwt)),
        );
        if (appResponse.status === 401 || appResponse.status === 404) {
          const reason = yield* appResponse.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
            Effect.map(({ message }) => message),
            Effect.orElseSucceed(() => ""),
          );
          yield* Effect.logWarning("GitHub rejected the App's credentials", {
            appId: credentials.appId,
            status: appResponse.status,
            reason,
          });
          return yield* report({
            problems: [
              AppCredentialsRejected.make({
                appId: credentials.appId,
                status: appResponse.status,
                reason,
              }),
            ],
            covered: [],
          });
        }
        const app = yield* appResponse.status >= 200 && appResponse.status < 300
          ? decode("read-app", appResponse, AppResponse)
          : refuse("read-app", appResponse);
        const owner = toAccount(app.owner);
        const identity = AppIdentity.make({
          slug: app.slug,
          owner,
          settingsUrl:
            owner.type === "Organization"
              ? `https://github.com/organizations/${owner.login}/settings/apps/${app.slug}`
              : `https://github.com/settings/apps/${app.slug}`,
          installUrl: `https://github.com/apps/${app.slug}/installations/new`,
        });

        const installations = yield* fetchJson(
          "list-installations",
          HttpClientRequest.get(`${API_ROOT}/app/installations?per_page=100`).pipe(authorized(jwt)),
          InstallationsResponse,
        );
        const requests = yield* fetchJson(
          "list-installation-requests",
          HttpClientRequest.get(`${API_ROOT}/app/installation-requests?per_page=100`).pipe(
            authorized(jwt),
          ),
          InstallationRequestsResponse,
        ).pipe(
          Effect.catch((error) =>
            Effect.logDebug(
              "Could not list GitHub App installation requests; checking without them",
              {
                errorTag: error._tag,
                message: error.message,
              },
            ).pipe(Effect.as([])),
          ),
        );

        // A token is minted only for an installation that is the only one and isn't suspended;
        // the classifier reports the other cases without the installation's repositories.
        const [only, ...others] = installations;
        const access =
          only !== undefined && others.length === 0 && only.suspendedAt === null
            ? yield* Effect.asSome(installationAccess(only.id))
            : Option.none();

        const known = [owner, ...installations.map(({ account }) => toAccount(account))];
        const token = Option.map(access, (found) => found.token);
        const owners = yield* Effect.forEach(
          repositoryOwners(registry),
          (login) =>
            Option.match(
              Option.fromNullishOr(known.find((account) => sameLogin(account.login, login))),
              { onNone: () => ownerAccount(login, token), onSome: Effect.succeed },
            ),
          { concurrency: IN_FLIGHT },
        );
        const probes = Option.isSome(access)
          ? yield* probeUnlisted(registry, access.value.repositories, access.value.token)
          : new Map<string, RepositoryProbe>();

        const facts: AccessFacts = {
          app: identity,
          appPermissions: app.permissions,
          installations: installations.map((found) => ({
            id: found.id,
            account: toAccount(found.account),
            selection: found.repositorySelection,
            permissions: found.permissions,
            suspended:
              found.suspendedAt === null
                ? Option.none()
                : Option.some({
                    at: found.suspendedAt,
                    by: Option.map(Option.fromNullOr(found.suspendedBy), ({ login }) => login),
                  }),
            settingsUrl: found.htmlUrl,
            repositories: Option.map(access, ({ repositories }) => repositories),
          })),
          requests: requests.map(({ account, requester, createdAt }) => ({
            account: toAccount(account),
            requester: requester.login,
            requestedAt: createdAt,
          })),
          owners,
          probes,
        };
        return yield* report(classifyAccess(registry, facts));
      });

      return { inspect };
    }),
  );
}
