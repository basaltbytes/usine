import type { LoopPermissions } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { WriterAccount, BotLogin, WriterAccountId } from "@usine/core/worker";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  SynchronizedRef,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { appJwtSigner } from "./jwt.ts";
import {
  API_ROOT,
  authorized,
  invalidResponse,
  nextPageUrl,
  statusError,
  transportError,
  withGitHubReason,
} from "./http.ts";
import { type AppAuthenticationError, GitHubCredentials } from "./credentials.ts";
import {
  AppPermissionError,
  type CoveredProject,
  type InstalledRepository,
  type ProjectAccess,
  type TokenPermissions,
  deriveProjectAccess,
  installationGrants,
  missingPermissions,
  tokenPermissions,
} from "./access.ts";
import {
  type GitHubApiError,
  type GitHubAppError,
  type GitHubRateLimitError,
  type GitHubOperation,
  InvalidGitHubResponseError,
} from "./error.ts";
import {
  AppSlug,
  Installation,
  InstallationDiscoveryError,
  type InstallationGrants,
  InstallationId,
  InstallationToken,
  InstallationWide,
  RepositoryId,
  SingleRepository,
  type TokenScope,
} from "./installation.ts";

import { WebhookDelivery, WebhookDeliveryId, WebhookDeliveriesFromJson } from "./delivery.ts";

const TOKEN_MAX_LIFETIME_MS = 60 * 60 * 1_000;
/** The margin for clock skew between GitHub and this machine when checking token expiry, in milliseconds. */
const TOKEN_CLOCK_SKEW_MARGIN_MS = 3 * 60 * 1_000;
/** The remaining token lifetime below which the shared lease is renewed, in milliseconds. */
const LEASE_RENEWAL_MARGIN_MS = 5 * 60 * 1_000;

/** The installation and its installation-wide orchestrator token. */
interface Lease {
  readonly installation: Installation;
  readonly token: InstallationToken;
}

const InstallationResponse = Schema.Struct({
  id: InstallationId,
  appSlug: AppSlug,
  account: Schema.Struct({ login: Schema.NonEmptyString }),
  permissions: Schema.Record(Schema.String, Schema.String),
  suspendedAt: Schema.NullOr(Schema.String),
}).pipe(Schema.encodeKeys({ appSlug: "app_slug", suspendedAt: "suspended_at" }));

const InstallationsResponse = Schema.Array(InstallationResponse);

const UserResponse = Schema.Struct({ login: BotLogin, id: WriterAccountId });

const RepositoryResponse = Schema.Struct({
  id: RepositoryId,
  name: RepositoryName,
}).pipe(Schema.encodeKeys({ name: "full_name" }));

const RepositoriesResponse = Schema.Struct({
  totalCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  repositories: Schema.Array(RepositoryResponse),
}).pipe(Schema.encodeKeys({ totalCount: "total_count" }));

const TokenResponse = Schema.Struct({
  token: Schema.NonEmptyString,
  expiresAt: Schema.DateTimeUtcFromString,
  repositories: RepositoryResponse.pipe(Schema.Array, Schema.OptionFromOptionalKey),
}).pipe(Schema.encodeKeys({ expiresAt: "expires_at" }));

/** Returns the operation name and request body for minting a token of `scope` with `permissions`. */
const mintPlan = (
  scope: TokenScope,
  permissions: TokenPermissions,
): { operation: GitHubOperation; body: Schema.Json } =>
  scope._tag === "InstallationWide"
    ? {
        operation: "mint-installation-token",
        body: { permissions },
      }
    : {
        operation: "mint-worker-token",
        body: { permissions, repository_ids: [scope.repositoryId] },
      };

/**
 * The instance's GitHub App identity and repository access. Orchestrator operations share an
 * installation-wide token; each worker token is minted for its attempt's repository.
 */
export class GitHubApp extends Context.Service<
  GitHubApp,
  {
    /** Returns the installation page for this App, including before its first installation. */
    readonly installationUrl: Effect.Effect<string, GitHubAppError>;
    /** Sets the App's webhook URL and JSON encoding; the App must already have an active webhook. */
    readonly configureWebhook: (url: URL) => Effect.Effect<void, GitHubAppError>;
    /**
     * Reads delivery summaries with IDs greater than `after`, newest first. Pass `None` for
     * the first read. Reads at most ten pages of 100 summaries and drops older hints at that
     * limit; polling still detects repository changes.
     */
    readonly deliveries: (
      after: Option.Option<WebhookDeliveryId>,
    ) => Effect.Effect<ReadonlyArray<WebhookDelivery>, GitHubAppError>;
    /** Lists every repository accessible to the installation, following all pages. */
    readonly repositories: Effect.Effect<ReadonlyArray<RepositoryName>, GitHubAppError>;
    /**
     * Returns the single active installation after checking its required permissions.
     * Shares discovery and token renewal with `installationToken`; missing, multiple, or
     * suspended installations fail with `InstallationDiscoveryError`.
     */
    readonly installation: Effect.Effect<Installation, GitHubAppError>;
    /**
     * Returns the App's bot account, `<slug>[bot]`, read from GitHub's users API once per App
     * slug.
     */
    readonly botAccount: Effect.Effect<WriterAccount, GitHubAppError>;
    /**
     * Returns the shared installation-wide token for orchestrator operations. Renews it when
     * five minutes or less remain, sharing one discovery and mint across concurrent callers.
     */
    readonly installationToken: Effect.Effect<InstallationToken, GitHubAppError>;
    /**
     * Checks `registry` against all installation repositories, matching names without case
     * sensitivity. Returns one result per registry entry in input order; an uncovered
     * repository is a `ProjectNotInstalledError` value, not a failed effect.
     */
    readonly projectAccess: (
      registry: ReadonlyArray<RepositoryName>,
    ) => Effect.Effect<ReadonlyArray<ProjectAccess>, GitHubAppError>;
    /**
     * Mints a new token for `project` on every call, using `permissions` to select the loop's
     * `WORKER_TOKEN_PERMISSIONS`. For `write`, reads the installation again first and
     * omits `workflows` if the installation now withholds it; a failed read fails the mint.
     * Fails with `InvalidGitHubResponseError` if GitHub does not confirm exactly the covered
     * repository ID or returns an invalid expiry.
     */
    readonly workerToken: (
      project: CoveredProject,
      permissions: LoopPermissions,
    ) => Effect.Effect<InstallationToken, GitHubAppError>;
  }
>()("@usine/github/github-app/GitHubApp") {
  /**
   * Provides App operations using the supplied credentials and HTTP client. Imports the signing
   * key during construction, which can fail with `AppAuthenticationError`; installation
   * discovery and token minting occur on demand.
   */
  static readonly layer: Layer.Layer<
    GitHubApp,
    AppAuthenticationError,
    GitHubCredentials | HttpClient.HttpClient
  > = Layer.effect(
    GitHubApp,
    Effect.gen(function* () {
      const credentials = yield* GitHubCredentials;
      const sign = yield* appJwtSigner(credentials);
      const http = yield* HttpClient.HttpClient;

      const fetchResponse = Effect.fn("GitHubApp.fetch")(function* (
        operation: GitHubOperation,
        request: HttpClientRequest.HttpClientRequest,
      ) {
        yield* Effect.annotateCurrentSpan({ appId: credentials.appId, operation });
        const response = yield* http
          .execute(request)
          .pipe(Effect.mapError((error) => transportError(operation, error)));
        if (response.status < 200 || response.status >= 300) {
          const now = yield* Clock.currentTimeMillis;
          const failure = statusError(operation, response, now);
          if (failure._tag === "GitHubRateLimitError") return yield* failure;
          const explained = yield* withGitHubReason(failure, response);
          return yield* explained;
        }
        return response;
      });

      const fetchJson = <S extends Schema.Codec<unknown, unknown, never, unknown>>(
        operation: GitHubOperation,
        request: HttpClientRequest.HttpClientRequest,
        schema: S,
      ): Effect.Effect<
        S["Type"],
        GitHubApiError | GitHubRateLimitError | InvalidGitHubResponseError
      > =>
        fetchResponse(operation, request).pipe(
          Effect.flatMap((response) =>
            HttpClientResponse.schemaBodyJson(schema)(response).pipe(
              Effect.mapError((error) => invalidResponse(operation, error.message)),
            ),
          ),
        );

      const deliveries = Effect.fn("GitHubApp.deliveries")(function* (
        after: Option.Option<WebhookDeliveryId>,
      ) {
        yield* Effect.annotateCurrentSpan({
          appId: credentials.appId,
          after: Option.getOrNull(after),
        });
        const jwt = yield* sign();
        let next = Option.some(`${API_ROOT}/app/hook/deliveries?per_page=100`);
        const found: Array<WebhookDelivery> = [];
        for (let page = 0; page < 10 && Option.isSome(next); page += 1) {
          const response = yield* fetchResponse(
            "poll-webhook-deliveries",
            HttpClientRequest.get(next.value).pipe(authorized(jwt)),
          );
          const summaries = yield* response.text.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(WebhookDeliveriesFromJson)),
            Effect.mapError((error) => invalidResponse("poll-webhook-deliveries", error.message)),
          );
          const fresh = summaries.filter(
            (delivery) => Option.isNone(after) || BigInt(delivery.id) > BigInt(after.value),
          );
          found.push(...fresh);
          if (fresh.length < summaries.length) return found;
          next = nextPageUrl(response.headers.link);
        }
        if (Option.isSome(next)) {
          yield* Effect.logWarning("Webhook delivery page limit reached; older hints dropped", {
            appId: credentials.appId,
            deliveries: found.length,
          });
        }
        return found;
      });

      const discoverInstallation = Effect.fn("GitHubApp.discoverInstallation")(function* () {
        const jwt = yield* sign();
        const [found, ...others] = yield* fetchJson(
          "discover-installation",
          HttpClientRequest.get(`${API_ROOT}/app/installations?per_page=2`).pipe(authorized(jwt)),
          InstallationsResponse,
        );
        if (found === undefined) {
          return yield* InstallationDiscoveryError.make({
            reason: "missing",
            message:
              "The GitHub App is not installed on any account. Install it on the account that owns the repositories.",
          });
        }
        if (others.length > 0) {
          return yield* InstallationDiscoveryError.make({
            reason: "multiple",
            message:
              "The GitHub App has more than one installation. Uninstall it from every account except one.",
          });
        }
        if (found.suspendedAt !== null) {
          return yield* InstallationDiscoveryError.make({
            reason: "suspended",
            message:
              "The GitHub App installation is suspended. Unsuspend it in the installation settings on GitHub.",
          });
        }
        const missing = missingPermissions(found.permissions);
        if (missing.length > 0) {
          return yield* AppPermissionError.make({
            missing,
            message: `The GitHub App installation is missing permissions: ${missing.join(", ")}. Grant them in the GitHub App settings, then approve the change on the installation.`,
          });
        }
        const grants = installationGrants(found.permissions);
        yield* Effect.annotateCurrentSpan({ installationId: found.id, ...grants });
        if (grants.workflows === "withheld") {
          yield* Effect.logInfo(
            "The GitHub App installation withholds workflows: write; tokens omit it, so GitHub refuses pushes that add, change, or delete workflow files",
            { installationId: found.id },
          );
        }
        if (grants.actions === "withheld") {
          yield* Effect.logInfo(
            "The GitHub App installation withholds actions: write. Tokens omit it, so usine cannot rerun workflows.",
            { installationId: found.id },
          );
        }
        if (grants.checks === "withheld") {
          yield* Effect.logInfo(
            "The GitHub App installation withholds checks: write; usine posts no check run for the loops that name one",
            { installationId: found.id },
          );
        }
        if (grants.statuses === "withheld") {
          yield* Effect.logInfo(
            "The GitHub App installation withholds commit status access. CI fixes on private repositories stay charged when GitHub refuses the status read.",
            { installationId: found.id },
          );
        }
        return Installation.make({
          id: found.id,
          accountLogin: found.account.login,
          appSlug: found.appSlug,
          ...grants,
        });
      });

      /**
       * Mints a token of `scope`. If discovery of optional grants fails, the mint fails
       * before sending a token request.
       */
      const mintToken = Effect.fn("GitHubApp.mintToken")(function* (
        installationId: InstallationId,
        scope: TokenScope,
        grants: Effect.Effect<InstallationGrants, GitHubAppError>,
      ) {
        const permissions = yield* tokenPermissions(scope, grants);
        const { operation, body } = mintPlan(scope, permissions);
        yield* Effect.annotateCurrentSpan({
          installationId,
          operation,
          scope: scope._tag,
          permissions: scope._tag === "SingleRepository" ? scope.permissions : "installation",
          actions: permissions.actions ?? "none",
          workflows: permissions.workflows !== undefined,
          checks: permissions.checks ?? "none",
          statuses: permissions.statuses ?? "none",
        });
        const jwt = yield* sign();
        const response = yield* fetchJson(
          operation,
          HttpClientRequest.post(
            `${API_ROOT}/app/installations/${installationId}/access_tokens`,
          ).pipe(HttpClientRequest.bodyJsonUnsafe(body), authorized(jwt)),
          TokenResponse,
        );
        const now = yield* Clock.currentTimeMillis;
        const lifetime = DateTime.toEpochMillis(response.expiresAt) - now;
        if (lifetime <= 0 || lifetime > TOKEN_MAX_LIFETIME_MS + TOKEN_CLOCK_SKEW_MARGIN_MS) {
          return yield* InvalidGitHubResponseError.make({
            operation,
            message:
              "GitHub returned an installation token that is expired or exceeds the one-hour lifetime limit",
            detail: `expires_at ${DateTime.formatIso(response.expiresAt)} is ${lifetime}ms from now`,
          });
        }
        if (lifetime > TOKEN_MAX_LIFETIME_MS) {
          yield* Effect.logInfo("Accepted GitHub token clock skew; capped the local lease", {
            installationId,
            operation,
            skewMillis: lifetime - TOKEN_MAX_LIFETIME_MS,
          });
        }
        const confirmed = Option.getOrElse(response.repositories, () => []);
        if (
          scope._tag === "SingleRepository" &&
          !(confirmed.length === 1 && confirmed.every((repo) => repo.id === scope.repositoryId))
        ) {
          return yield* InvalidGitHubResponseError.make({
            operation,
            message:
              "GitHub did not confirm that the worker token is scoped to exactly one repository",
            detail: `expected repository ID ${scope.repositoryId}, got [${confirmed.map((repo) => repo.id).join(", ")}]`,
          });
        }
        return InstallationToken.make({
          actionsWrite: permissions.actions === "write",
          value: Redacted.make(response.token),
          expiresAt: DateTime.makeUnsafe(now + Math.min(lifetime, TOKEN_MAX_LIFETIME_MS)),
          scope,
        });
      });

      const installedRepositories = Effect.fn("GitHubApp.installedRepositories")(function* (
        token: InstallationToken,
      ) {
        const installed: Array<InstalledRepository> = [];
        for (let page = 1; ; page += 1) {
          const response = yield* fetchJson(
            "list-installation-repositories",
            HttpClientRequest.get(
              `${API_ROOT}/installation/repositories?per_page=100&page=${page}`,
            ).pipe(authorized(token.value)),
            RepositoriesResponse,
          );
          installed.push(...response.repositories);
          if (installed.length >= response.totalCount) return installed;
          if (response.repositories.length === 0) {
            return yield* InvalidGitHubResponseError.make({
              operation: "list-installation-repositories",
              message: "GitHub returned an empty page before it listed total_count repositories",
              detail: `page ${page} was empty after ${installed.length} of ${response.totalCount} repositories`,
            });
          }
        }
      });

      const leaseRef = yield* SynchronizedRef.make(Option.none<Lease>());

      /** Returns the current lease, renewing it inside the ref if its token is within the margin. */
      const lease = Effect.fn("GitHubApp.lease")(() =>
        SynchronizedRef.modifyEffect(leaseRef, (current) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (
              Option.isSome(current) &&
              DateTime.toEpochMillis(current.value.token.expiresAt) - now > LEASE_RENEWAL_MARGIN_MS
            ) {
              const kept: [Lease, Option.Option<Lease>] = [current.value, current];
              return kept;
            }
            const installation = yield* discoverInstallation();
            const token = yield* mintToken(
              installation.id,
              InstallationWide.make(),
              Effect.succeed(installation),
            );
            const renewed: Lease = { installation, token };
            const stored: [Lease, Option.Option<Lease>] = [renewed, Option.some(renewed)];
            return stored;
          }),
        ),
      );

      const botAccountRef = yield* SynchronizedRef.make(
        Option.none<{ readonly appSlug: AppSlug; readonly account: WriterAccount }>(),
      );

      const botAccount = Effect.suspend(() =>
        SynchronizedRef.modifyEffect(botAccountRef, (current) =>
          Effect.gen(function* () {
            const { installation, token } = yield* lease();
            const { appSlug } = installation;
            yield* Effect.annotateCurrentSpan({ appSlug });
            if (Option.isSome(current) && current.value.appSlug === appSlug) {
              const kept: [WriterAccount, typeof current] = [current.value.account, current];
              return kept;
            }
            const user = yield* fetchJson(
              "read-bot-account",
              HttpClientRequest.get(
                `${API_ROOT}/users/${encodeURIComponent(`${appSlug}[bot]`)}`,
              ).pipe(authorized(token.value)),
              UserResponse,
            );
            const account = WriterAccount.make(user);
            yield* Effect.logInfo("Read the App's bot account", {
              appSlug,
              login: account.login,
              id: account.id,
            });
            const stored: [WriterAccount, typeof current] = [
              account,
              Option.some({ appSlug, account }),
            ];
            return stored;
          }),
        ),
      ).pipe(Effect.withSpan("GitHubApp.botAccount"));

      return {
        installationUrl: Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({ appId: credentials.appId });
          const jwt = yield* sign();
          const app = yield* fetchJson(
            "read-app",
            HttpClientRequest.get(`${API_ROOT}/app`).pipe(authorized(jwt)),
            Schema.Struct({ slug: AppSlug }),
          );
          return `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new`;
        }).pipe(Effect.withSpan("GitHubApp.installationUrl")),
        configureWebhook: Effect.fn("GitHubApp.configureWebhook")(function* (url: URL) {
          yield* Effect.annotateCurrentSpan({ appId: credentials.appId });
          const jwt = yield* sign();
          yield* fetchResponse(
            "configure-webhook",
            HttpClientRequest.patch(`${API_ROOT}/app/hook/config`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ url: url.href, content_type: "json" }),
              authorized(jwt),
            ),
          );
          yield* Effect.logInfo("Configured the App webhook endpoint", {
            appId: credentials.appId,
          });
        }),
        deliveries,
        repositories: Effect.gen(function* () {
          const { token, installation } = yield* lease();
          yield* Effect.annotateCurrentSpan({ installationId: installation.id });
          const repositories = yield* installedRepositories(token);
          yield* Effect.logDebug("Listed installation repositories", {
            count: repositories.length,
          });
          return repositories.map(({ name }) => name);
        }).pipe(Effect.withSpan("GitHubApp.repositories")),
        installation: Effect.suspend(() =>
          Effect.map(lease(), (current) => current.installation),
        ).pipe(Effect.withSpan("GitHubApp.installation")),
        botAccount,
        installationToken: Effect.suspend(() =>
          Effect.map(lease(), (current) => current.token),
        ).pipe(Effect.withSpan("GitHubApp.installationToken")),
        projectAccess: Effect.fn("GitHubApp.projectAccess")(function* (
          registry: ReadonlyArray<RepositoryName>,
        ) {
          const { installation, token } = yield* lease();
          const installed = yield* installedRepositories(token);
          return deriveProjectAccess(installation, registry, installed);
        }),
        workerToken: Effect.fn("GitHubApp.workerToken")(
          (project: CoveredProject, permissions: LoopPermissions) =>
            mintToken(
              project.installationId,
              SingleRepository.make({
                repository: project.repository,
                repositoryId: project.repositoryId,
                permissions,
              }),
              // The installation's current grants, not the lease's, so a later change to
              // `workflows` applies to the next token.
              discoverInstallation(),
            ),
        ),
      };
    }),
  );
}

export {
  APP_REPOSITORY_PERMISSIONS,
  REQUIRED_REPOSITORY_PERMISSIONS,
  WORKER_TOKEN_PERMISSIONS,
  deriveProjectAccess,
  missingPermissions,
  type InstalledRepository,
  type RequiredRepositoryPermission,
  CoveredProject,
  ProjectNotInstalledError,
  ProjectAccess,
  AppPermissionError,
} from "./access.ts";
export {
  AppId,
  PrivateKey,
  RedactedPrivateKey,
  AppCredentials,
  GitHubCredentials,
  AppAuthenticationError,
} from "./credentials.ts";
export {
  AppSlug,
  InstallationId,
  RepositoryId,
  Installation,
  InstallationWide,
  SingleRepository,
  TokenScope,
  InstallationToken,
  InstallationDiscoveryReason,
  InstallationDiscoveryError,
  type InstallationGrants,
} from "./installation.ts";
export {
  GitHubOperation,
  GitHubApiError,
  GitHubRateLimitError,
  InvalidGitHubResponseError,
  GitHubAppError,
  type GitHubServerError,
  isRefusal,
  isServerError,
} from "./error.ts";

export { WebhookDelivery, WebhookDeliveryId } from "./delivery.ts";
