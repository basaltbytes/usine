import { GitHubUserId } from "@usine/core/access";
import type { LoopPermissions } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName, splitRepositoryName } from "@usine/core/repository";
import {
  Clock,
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
import { type GitHubError, type GitHubOperation, GitHubTokenUnavailableError } from "../error.ts";
import {
  API_ROOT,
  authorized,
  invalidResponse,
  statusError,
  transportError,
  withGitHubReason,
} from "../http.ts";
import { type AppSlug, RepositoryId } from "../installation.ts";
import {
  CheckRunAccess,
  GitHubIdentity,
  PersonalWriter,
  type RepositoryAccess,
  ReachableRepository,
  RepositoryToken,
  RepositoryUnreachableError,
  type UnreachableReason,
} from "./identity.ts";
import { PersonalToken } from "./token.ts";

export { PersonalToken, personalTokenLayer } from "./token.ts";

/** The time after which a token read checks the token again, in milliseconds. */
const RECHECK_MILLIS = 60_000;
/** The lifetime of an Attempt's token, which the executor renews five minutes before it ends. */
const REPOSITORY_TOKEN_MILLIS = 15 * 60_000;
/** The pages of 100 repositories that the registry picker reads, most recently pushed first. */
const REPOSITORY_PAGES = 3;
const ACCESS_CONCURRENCY = 4;

const User = Schema.Struct({ login: OperatorLogin, id: GitHubUserId });
const Permissions = Schema.Struct({ push: Schema.Boolean }).pipe(Schema.optionalKey);
const Repository = Schema.Struct({ id: RepositoryId, permissions: Permissions });
const UserRepositories = Schema.Array(
  Schema.Struct({ full_name: RepositoryName, permissions: Permissions }),
);
const decodeErrorBody = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));

/** The kind of token, from its prefix, for logs. */
const tokenKind = (token: Redacted.Redacted<string>) => {
  const value = Redacted.value(token);
  if (value.startsWith("gho_")) return "oauth";
  if (value.startsWith("ghp_")) return "classic";
  return "unknown";
};

/** Returns the `message` of GitHub's error body, without a final period. */
const gitHubMessage = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(
    Effect.map((body) =>
      Option.flatMap(decodeErrorBody(body), ({ message }) => {
        const trimmed = message.trim().replace(/\.$/u, "");
        return trimmed === "" ? Option.none() : Option.some(trimmed);
      }),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** Returns `: <GitHub's message>`, or an empty string without one. */
const because = (message: Option.Option<string>) =>
  Option.match(message, { onNone: () => "", onSome: (text) => `: ${text}` });

/** Returns the authorization link of an `X-GitHub-SSO` header, as gh reads it. */
const ssoUrl = (header: string) => Option.fromNullishOr(/\burl=([^;]+)/u.exec(header)?.[1]);

/**
 * Provides a personal identity: usine acts on GitHub as the account of `PersonalToken`. Building it
 * reads the token and `GET /user`, and fails if GitHub rejects the token, if it's a fine-grained
 * token, which can't read check runs, or if it lacks the `repo` scope. A token read after 60
 * seconds reads the token again and checks that its account didn't change. Check runs are
 * `unavailable`; `formerApps` are the Apps whose check runs are still usine's own.
 */
export const personalIdentityLayer = (options: {
  readonly formerApps: ReadonlyArray<AppSlug>;
}): Layer.Layer<GitHubIdentity, GitHubError, PersonalToken | HttpClient.HttpClient> =>
  Layer.effect(
    GitHubIdentity,
    Effect.gen(function* () {
      const tokens = yield* PersonalToken;
      const http = yield* HttpClient.HttpClient;
      const { source } = tokens;
      const unavailable = (reason: GitHubTokenUnavailableError["reason"], message: string) =>
        GitHubTokenUnavailableError.make({ source, reason, message });

      const rejected = (response: HttpClientResponse.HttpClientResponse) =>
        Effect.flatMap(gitHubMessage(response), (message) =>
          Effect.fail(
            unavailable(
              "rejected",
              source === "gh"
                ? `GitHub rejected the token from gh${because(message)}. Run gh auth login.`
                : `GitHub rejected USINE_GITHUB_TOKEN${because(message)}. Replace it in the instance .env file and restart usine.`,
            ),
          ),
        );

      const failed = Effect.fn("GitHubIdentity.personal.failed")(function* (
        operation: GitHubOperation,
        response: HttpClientResponse.HttpClientResponse,
      ) {
        const now = yield* Clock.currentTimeMillis;
        const failure = statusError(operation, response, now);
        if (failure._tag === "GitHubRateLimitError") return yield* failure;
        const explained = yield* withGitHubReason(failure, response);
        return yield* explained;
      });

      const send = (operation: GitHubOperation, request: HttpClientRequest.HttpClientRequest) =>
        http.execute(request).pipe(Effect.mapError((error) => transportError(operation, error)));

      /**
       * Reads the account of `token`. Returns `None` when GitHub answers that it didn't change
       * since `etag`. Fails for a token that usine can't use.
       */
      const inspect = Effect.fn("GitHubIdentity.personal.inspect")(function* (
        token: Redacted.Redacted<string>,
        etag: Option.Option<string>,
      ) {
        if (Redacted.value(token).startsWith("github_pat_"))
          return yield* unavailable(
            "fine-grained",
            source === "gh"
              ? "The token from gh is a fine-grained personal access token, which can't read check runs. Run gh auth login to sign in with GitHub CLI's own token."
              : "USINE_GITHUB_TOKEN is a fine-grained personal access token, which can't read check runs. Use your gh login, or a classic token with the repo and workflow scopes.",
          );
        const request = HttpClientRequest.get(`${API_ROOT}/user`).pipe(authorized(token));
        const response = yield* send(
          "read-user",
          Option.match(etag, {
            onNone: () => request,
            onSome: (value) => HttpClientRequest.setHeader(request, "if-none-match", value),
          }),
        );
        if (response.status === 304) return Option.none();
        if (response.status === 401) return yield* rejected(response);
        if (response.status < 200 || response.status >= 300)
          return yield* failed("read-user", response);
        const user = yield* HttpClientResponse.schemaBodyJson(User)(response).pipe(
          Effect.mapError((error) => invalidResponse("read-user", error.message)),
        );
        const scopes = Option.map(
          Option.fromUndefinedOr(response.headers["x-oauth-scopes"]),
          (header) => header.split(",").map((scope) => scope.trim()),
        );
        if (Option.exists(scopes, (granted) => !granted.includes("repo")))
          return yield* unavailable(
            "missing-repo-scope",
            source === "gh"
              ? "The token from gh lacks the repo scope. Run gh auth refresh --scopes repo."
              : "USINE_GITHUB_TOKEN lacks the repo scope. Use a classic token with the repo and workflow scopes.",
          );
        return Option.some({
          user,
          etag: Option.fromUndefinedOr(response.headers.etag),
          workflows: Option.match(scopes, {
            onNone: () => "unknown" as const,
            onSome: (granted) => (granted.includes("workflow") ? "granted" : "withheld"),
          }),
        });
      });

      const initial = yield* tokens.read;
      const inspected = yield* inspect(initial, Option.none());
      if (Option.isNone(inspected))
        return yield* invalidResponse(
          "read-user",
          "GitHub answered 304 to a request without an ETag",
        );
      const { user, workflows } = inspected.value;
      if (workflows === "withheld")
        yield* Effect.logWarning(
          source === "gh"
            ? "The token from gh lacks the workflow scope, so GitHub refuses pushes that change files in .github/workflows. To add it, run gh auth refresh --scopes workflow."
            : "USINE_GITHUB_TOKEN lacks the workflow scope, so GitHub refuses pushes that change files in .github/workflows.",
          { login: user.login, source },
        );
      yield* Effect.logInfo("Acting on GitHub with a personal identity", {
        login: user.login,
        source,
        tokenKind: tokenKind(initial),
        workflows,
      });

      const state = yield* SynchronizedRef.make({
        token: initial,
        checkedAt: yield* Clock.currentTimeMillis,
        etag: inspected.value.etag,
      });

      const token = SynchronizedRef.modifyEffect(state, (current) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (now - current.checkedAt < RECHECK_MILLIS) {
            const kept: [Redacted.Redacted<string>, typeof current] = [current.token, current];
            return kept;
          }
          const next = yield* tokens.read;
          const read = yield* inspect(next, current.etag);
          if (Option.isSome(read) && read.value.user.id !== user.id) {
            const other = read.value.user.login;
            yield* Effect.logError("The account of the personal GitHub token changed", {
              login: user.login,
              other,
              source,
            });
            return yield* unavailable(
              "account-changed",
              `The gh login changed from ${user.login} to ${other} while usine was running. Restart usine to act as ${other}, or switch gh back to ${user.login}.`,
            );
          }
          yield* Effect.logDebug("Checked the personal GitHub token again", {
            login: user.login,
            source,
            unchanged: Option.isNone(read),
          });
          const rechecked: [Redacted.Redacted<string>, typeof current] = [
            next,
            {
              token: next,
              checkedAt: now,
              etag: Option.match(read, {
                onNone: () => current.etag,
                onSome: ({ etag }) => etag,
              }),
            },
          ];
          return rechecked;
        }),
      ).pipe(
        Effect.map((value) => ({ value })),
        Effect.withSpan("GitHubIdentity.personal.token", {
          attributes: { login: user.login, source },
        }),
      );

      const unreachable = (
        repository: RepositoryName,
        reason: UnreachableReason,
        message: string,
      ) => RepositoryUnreachableError.make({ repository, reason, message });

      const accessOf = Effect.fn("GitHubIdentity.personal.repositoryAccess")(function* (
        repository: RepositoryName,
      ): Effect.fn.Return<RepositoryAccess, GitHubError> {
        yield* Effect.annotateCurrentSpan({ repository, login: user.login });
        const { value } = yield* token;
        const { owner, name } = splitRepositoryName(repository);
        const response = yield* send(
          "read-repository",
          HttpClientRequest.get(
            `${API_ROOT}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
          ).pipe(authorized(value)),
        );
        const { login } = user;
        if (response.status === 200) {
          const found = yield* HttpClientResponse.schemaBodyJson(Repository)(response).pipe(
            Effect.mapError((error) => invalidResponse("read-repository", error.message)),
          );
          if (found.permissions?.push === true)
            return ReachableRepository.make({ repository, repositoryId: found.id });
          return unreachable(
            repository,
            "read-only",
            `${login} can read ${repository} but can't push to it. usine needs write access to push branches and change labels.`,
          );
        }
        if (response.status === 401) return yield* rejected(response);
        if (response.status === 404)
          return unreachable(
            repository,
            "not-found",
            `${login} can't read ${repository}: GitHub returned 404. Check the name, and that ${login} has access to it. ${
              source === "gh"
                ? `If ${owner} uses SAML single sign-on, sign in to ${owner} on github.com, then run gh auth login again.`
                : `If ${owner} uses SAML single sign-on, authorize the token for ${owner} in your token settings on github.com.`
            }`,
          );
        if (response.status === 403) {
          const now = yield* Clock.currentTimeMillis;
          const limited = statusError("read-repository", response, now);
          if (limited._tag === "GitHubRateLimitError") return yield* limited;
          const sso = Option.fromUndefinedOr(response.headers["x-github-sso"]);
          if (Option.isSome(sso))
            return unreachable(
              repository,
              "sso-required",
              Option.match(ssoUrl(sso.value), {
                onSome: (url) =>
                  `${owner} requires SAML single sign-on, and the token isn't authorized for it. Open ${url} to authorize it; the link expires after one hour.`,
                onNone: () =>
                  source === "gh"
                    ? `${owner} requires SAML single sign-on, and the token isn't authorized for it. Sign in to ${owner} on github.com, then run gh auth login again.`
                    : `${owner} requires SAML single sign-on, and the token isn't authorized for it. Sign in to ${owner} on github.com, then authorize the token for ${owner} in your token settings.`,
              }),
            );
          const message = yield* gitHubMessage(response).pipe(Effect.map(because));
          return unreachable(
            repository,
            "refused",
            source === "gh"
              ? `GitHub refused access to ${repository} with the token from gh${message}. Ask an owner of ${owner} whether the organization allows it.`
              : `GitHub refused access to ${repository} with USINE_GITHUB_TOKEN${message}. The ${owner} organization may not allow this kind of token; use your gh login, or ask an owner of ${owner}.`,
          );
        }
        return yield* failed("read-repository", response);
      });

      const repositoryAccess = (registry: ReadonlyArray<RepositoryName>) =>
        Effect.forEach(registry, accessOf, { concurrency: ACCESS_CONCURRENCY });

      const reachable = yield* Ref.make(new Set<RepositoryName>());

      return GitHubIdentity.of({
        token,
        writer: Effect.succeed(
          PersonalWriter.make({ account: { login: user.login, id: user.id }, source }),
        ),
        repositories: Effect.gen(function* () {
          const found: Array<RepositoryName> = [];
          for (let page = 1; page <= REPOSITORY_PAGES; page += 1) {
            const { value } = yield* token;
            const query = new URLSearchParams({
              affiliation: "owner,collaborator,organization_member",
              sort: "pushed",
              per_page: "100",
              page: String(page),
            });
            const response = yield* send(
              "list-user-repositories",
              HttpClientRequest.get(`${API_ROOT}/user/repos?${query}`).pipe(authorized(value)),
            );
            if (response.status === 401) return yield* rejected(response);
            if (response.status !== 200) return yield* failed("list-user-repositories", response);
            const sso = response.headers["x-github-sso"];
            if (sso !== undefined)
              yield* Effect.logWarning(
                "GitHub left out the repositories of organizations whose SAML single sign-on the token isn't authorized for",
                { login: user.login, sso },
              );
            const listed = yield* HttpClientResponse.schemaBodyJson(UserRepositories)(
              response,
            ).pipe(
              Effect.mapError((error) => invalidResponse("list-user-repositories", error.message)),
            );
            found.push(
              ...listed
                .filter(({ permissions }) => permissions?.push === true)
                .map(({ full_name }) => full_name),
            );
            if (listed.length < 100) return found;
          }
          yield* Effect.logInfo("Listed the most recently pushed repositories only", {
            login: user.login,
            pages: REPOSITORY_PAGES,
          });
          return found;
        }).pipe(Effect.withSpan("GitHubIdentity.personal.repositories")),
        repositoryAccess,
        repositoryToken: Effect.fn("GitHubIdentity.personal.repositoryToken")(function* (
          repository: RepositoryName,
          permissions: LoopPermissions,
        ) {
          yield* Effect.annotateCurrentSpan({ repository, permissions, login: user.login });
          if (!(yield* Ref.get(reachable)).has(repository)) {
            const access = yield* accessOf(repository);
            if (access._tag === "RepositoryUnreachableError") return yield* access;
            yield* Ref.update(reachable, (known) => new Set(known).add(repository));
          }
          const { value } = yield* token;
          return RepositoryToken.make({
            value,
            expiresAt: DateTime.makeUnsafe(
              (yield* Clock.currentTimeMillis) + REPOSITORY_TOKEN_MILLIS,
            ),
            username: user.login,
          });
        }),
        checkRuns: Effect.succeed(
          CheckRunAccess.make({ post: "unavailable", ownApps: options.formerApps }),
        ),
      });
    }),
  );
