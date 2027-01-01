import { GitHubUserId } from "@usine/core/access";
import type { LoopPermissions } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { WriterAccount, WriterAccountId } from "@usine/core/worker";
import {
  Clock,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Result,
  Schema,
  SynchronizedRef,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  type GitHubError,
  type GitHubOperation,
  GitHubTokenUnavailableError,
  isRefusal,
} from "../error.ts";
import {
  API_ROOT,
  authorized,
  invalidResponse,
  ssoRefusal,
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
  type WorkflowAccess,
} from "./identity.ts";
import { PersonalToken } from "./token.ts";

export { GhTokenVariable, PersonalToken, personalTokenLayer } from "./token.ts";

/** The time after which a token read checks the token again, in milliseconds. */
const RECHECK_MILLIS = 60_000;
/** The time before a failed check is tried again, in milliseconds. */
const RETRY_MILLIS = 15_000;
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

/** How messages name the token and tell the operator to fix it, by where it comes from. */
interface TokenWording {
  /** The token at the start of a sentence. */
  readonly subject: string;
  /** The token inside a sentence. */
  readonly name: string;
  /** How to replace a token that GitHub rejects. */
  readonly replace: string;
  /** How to get a token that isn't fine-grained. */
  readonly classic: string;
  /** How to get a token with `scope`. */
  readonly addScope: (scope: string) => string;
  /** What to do to authorize the token for the SAML single sign-on of `owner`. */
  readonly authorizeSso: (owner: string) => string;
  /** What to do when the `owner` organization refuses the token. */
  readonly policy: (owner: string) => string;
}

const wordingOf = ({ source, ghVariable }: PersonalToken["Service"]): TokenWording => {
  if (source === "environment")
    return {
      subject: "USINE_GITHUB_TOKEN",
      name: "USINE_GITHUB_TOKEN",
      replace: "Replace it in the instance .env file and restart usine.",
      classic: "Use your gh login, or a classic token with the repo and workflow scopes.",
      addScope: () => "Use a classic token with the repo and workflow scopes.",
      authorizeSso: (owner) =>
        `authorize the token for ${owner} in your token settings on github.com`,
      policy: (owner) =>
        `The ${owner} organization may not allow this kind of token; use your gh login, or ask an owner of ${owner}.`,
    };
  return Option.match(ghVariable, {
    onNone: () => ({
      subject: "The token from gh",
      name: "the token from gh",
      replace: "Run gh auth login.",
      classic: "Run gh auth login to sign in with GitHub CLI's own token.",
      addScope: (scope: string) => `Run gh auth refresh --scopes ${scope}.`,
      authorizeSso: (owner: string) =>
        `sign in to ${owner} on github.com, then run gh auth login again`,
      policy: (owner: string) => `Ask an owner of ${owner} whether the organization allows it.`,
    }),
    onSome: (variable) => ({
      subject: `${variable}, which gh reads,`,
      name: `${variable}, which gh reads`,
      replace: `Replace ${variable}, or unset it to use your gh login, and restart usine.`,
      classic: `Unset ${variable} to use your gh login, or set it to a classic token with the repo and workflow scopes.`,
      addScope: () =>
        `Set ${variable} to a classic token with the repo and workflow scopes, or unset it to use your gh login.`,
      authorizeSso: (owner: string) =>
        `authorize ${variable} for ${owner} in your token settings on github.com`,
      policy: (owner: string) =>
        `The ${owner} organization may not allow this kind of token; unset ${variable} to use your gh login, or ask an owner of ${owner}.`,
    }),
  });
};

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

/** The token that orchestrator requests use, and when a token read checks it again. */
interface TokenState {
  readonly token: Redacted.Redacted<string>;
  /** The epoch milliseconds at which a token read checks the token again. */
  readonly checkAt: number;
  /** The ETag of the account that the token was last read for. */
  readonly etag: Option.Option<string>;
  /** The refusal of the last check, which token reads return until `checkAt`. */
  readonly refusal: Option.Option<GitHubError>;
}

/**
 * Provides a personal identity: usine acts on GitHub as the account of `PersonalToken`. Building it
 * reads the token and `GET /user`, and fails if GitHub rejects the token, if it's a fine-grained
 * token, which can't read check runs, or if it lacks the `repo` scope. A token read after 60
 * seconds reads the token again and checks that its account didn't change. When the check can't
 * reach GitHub or gh, token reads keep the token they have; when GitHub or gh refuses, token reads
 * fail. Either way, the next check is 15 seconds later. Check runs are `unavailable`;
 * `formerApps` are the Apps whose check runs are still usine's own.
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
      const wording = wordingOf(tokens);
      const unavailable = (reason: GitHubTokenUnavailableError["reason"], message: string) =>
        GitHubTokenUnavailableError.make({ source, reason, message });

      const rejected = (response: HttpClientResponse.HttpClientResponse) =>
        Effect.flatMap(gitHubMessage(response), (message) =>
          Effect.fail(
            unavailable(
              "rejected",
              `GitHub rejected ${wording.name}${because(message)}. ${wording.replace}`,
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
            `${wording.subject} is a fine-grained personal access token, which can't read check runs. ${wording.classic}`,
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
            `${wording.subject} lacks the repo scope. ${wording.addScope("repo")}`,
          );
        return Option.some({
          user,
          etag: Option.fromUndefinedOr(response.headers.etag),
          workflows: Option.match(scopes, {
            onNone: (): WorkflowAccess => "unknown",
            onSome: (granted): WorkflowAccess =>
              granted.includes("workflow") ? "granted" : "withheld",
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
          `${wording.subject} lacks the workflow scope, so GitHub refuses pushes that change files in .github/workflows. ${wording.addScope("workflow")}`,
          { login: user.login, source },
        );
      yield* Effect.logInfo("Acting on GitHub with a personal identity", {
        login: user.login,
        source,
        ...Option.match(tokens.ghVariable, {
          onNone: () => ({}),
          onSome: (variable) => ({ variable }),
        }),
        tokenKind: tokenKind(initial),
        workflows,
      });

      /** Reads the token again and checks that it still belongs to the same account. */
      const recheck = Effect.fn("GitHubIdentity.personal.recheck")(function* (current: TokenState) {
        const next = yield* tokens.read;
        // Only the same token gets a conditional request: a new token gets a full read, which
        // checks its scopes, since an answer of 304 carries no scopes of its own.
        const same = Redacted.value(next) === Redacted.value(current.token);
        const read = yield* inspect(next, same ? current.etag : Option.none());
        if (Option.isSome(read) && read.value.user.id !== user.id) {
          const other = read.value.user.login;
          yield* Effect.logError("The account of the personal GitHub token changed", {
            login: user.login,
            other,
            source,
          });
          return yield* unavailable(
            "account-changed",
            source === "gh" && Option.isNone(tokens.ghVariable)
              ? `The gh login changed from ${user.login} to ${other} while usine was running. Restart usine to act as ${other}, or switch gh back to ${user.login}.`
              : `The account of ${wording.name} changed from ${user.login} to ${other} while usine was running. Restart usine to act as ${other}.`,
          );
        }
        yield* Effect.logDebug("Checked the personal GitHub token again", {
          login: user.login,
          source,
          unchanged: Option.isNone(read),
        });
        return {
          token: next,
          etag: Option.match(read, { onNone: () => current.etag, onSome: ({ etag }) => etag }),
        };
      });

      const state = yield* SynchronizedRef.make<TokenState>({
        token: initial,
        checkAt: (yield* Clock.currentTimeMillis) + RECHECK_MILLIS,
        etag: inspected.value.etag,
        refusal: Option.none(),
      });

      const token = SynchronizedRef.modifyEffect(state, (current) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (now < current.checkAt) {
            const kept: [Result.Result<Redacted.Redacted<string>, GitHubError>, TokenState] = [
              Option.match(current.refusal, {
                onNone: () => Result.succeed(current.token),
                onSome: Result.fail,
              }),
              current,
            ];
            return kept;
          }
          const checked = yield* recheck(current).pipe(Effect.result);
          if (Result.isSuccess(checked)) {
            const renewed: [Result.Result<Redacted.Redacted<string>, GitHubError>, TokenState] = [
              Result.succeed(checked.success.token),
              {
                token: checked.success.token,
                checkAt: now + RECHECK_MILLIS,
                etag: checked.success.etag,
                refusal: Option.none(),
              },
            ];
            return renewed;
          }
          const error = checked.failure;
          const refused = isRefusal(error);
          yield* refused
            ? Effect.logError("GitHub or gh refused the personal GitHub token; token reads fail", {
                login: user.login,
                source,
                errorTag: error._tag,
                message: error.message,
                retryMillis: RETRY_MILLIS,
              })
            : Effect.logWarning(
                "Could not check the personal GitHub token again; token reads keep the token they have",
                {
                  login: user.login,
                  source,
                  errorTag: error._tag,
                  message: error.message,
                  retryMillis: RETRY_MILLIS,
                },
              );
          const backedOff: [Result.Result<Redacted.Redacted<string>, GitHubError>, TokenState] = [
            refused ? Result.fail(error) : Result.succeed(current.token),
            {
              ...current,
              checkAt: now + RETRY_MILLIS,
              refusal: refused ? Option.some(error) : Option.none(),
            },
          ];
          return backedOff;
        }),
      ).pipe(
        Effect.flatMap(Effect.fromResult),
        Effect.map((value) => ({ value })),
        Effect.withSpan("GitHubIdentity.personal.token", {
          attributes: { login: user.login, source },
        }),
      );

      const unreachable = (
        repository: RepositoryName,
        reason: UnreachableReason,
        message: string,
      ) =>
        Effect.logInfo("The personal GitHub identity can't use the repository", {
          repository,
          login: user.login,
          reason,
        }).pipe(Effect.as(RepositoryUnreachableError.make({ repository, reason, message })));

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
          return yield* unreachable(
            repository,
            "read-only",
            `${login} can read ${repository} but can't push to it. usine needs write access to push branches and change labels.`,
          );
        }
        if (response.status === 401) return yield* rejected(response);
        if (response.status === 404)
          return yield* unreachable(
            repository,
            "not-found",
            `${login} can't read ${repository}: GitHub returned 404. Check the name, and that ${login} has access to it. If ${owner} uses SAML single sign-on, ${wording.authorizeSso(owner)}. If the name is wrong, correct it in usine.yaml, then run usine config import . (or npm run usine -- config import .) in the instance folder.`,
          );
        if (response.status === 403) {
          const now = yield* Clock.currentTimeMillis;
          const limited = statusError("read-repository", response, now);
          if (limited._tag === "GitHubRateLimitError") return yield* limited;
          const sso = ssoRefusal(response);
          if (Option.isSome(sso)) {
            const authorize = wording.authorizeSso(owner);
            return yield* unreachable(
              repository,
              "sso-required",
              Option.match(sso.value.authorizeUrl, {
                onSome: (url) =>
                  `${owner} requires SAML single sign-on, and the token isn't authorized for it. Open ${url} to authorize it; the link expires after one hour.`,
                onNone: () =>
                  `${owner} requires SAML single sign-on, and the token isn't authorized for it. To fix it, ${authorize}.`,
              }),
            );
          }
          const message = yield* gitHubMessage(response).pipe(Effect.map(because));
          return yield* unreachable(
            repository,
            "refused",
            `GitHub refused access to ${repository} with ${wording.name}${message}. ${wording.policy(owner)}`,
          );
        }
        return yield* failed("read-repository", response);
      });

      const repositoryAccess = (registry: ReadonlyArray<RepositoryName>) =>
        Effect.forEach(registry, accessOf, { concurrency: ACCESS_CONCURRENCY });

      const reachable = yield* Ref.make(new Set<RepositoryName>());

      const writer = PersonalWriter.make({
        account: WriterAccount.make({ login: user.login, id: WriterAccountId.make(user.id) }),
        source,
        workflows,
      });

      return GitHubIdentity.of({
        kind: "personal",
        token,
        writer: Effect.succeed(writer),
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
            if (access._tag === "RepositoryUnreachableError") {
              yield* Effect.logInfo(
                "Issued no token for a repository that the identity can't use",
                {
                  repository,
                  login: user.login,
                  reason: access.reason,
                },
              );
              return yield* access;
            }
            yield* Ref.update(reachable, (known) => new Set(known).add(repository));
          }
          const { value } = yield* token;
          const now = yield* Clock.currentTimeMillis;
          return RepositoryToken.make({
            value,
            expiresAt: DateTime.makeUnsafe(now + REPOSITORY_TOKEN_MILLIS),
            username: user.login,
          });
        }),
        checkRuns: Effect.succeed(
          CheckRunAccess.make({ post: "unavailable", ownApps: options.formerApps }),
        ),
      });
    }),
  );
