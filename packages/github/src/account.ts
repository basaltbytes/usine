import { type RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { type Brand, Clock, Effect, Option, type Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  API_ROOT,
  anonymous,
  authorized,
  invalidResponse,
  statusError,
  transportError,
} from "./http.ts";

/** How long `readAccount` waits for GitHub before it returns `Unknown`. */
const READ_TIMEOUT = "10 seconds";

/**
 * The kind of a GitHub account. `Missing`: GitHub has no account with this login. `Unknown`: the
 * lookup failed, or GitHub returned another kind, such as an enterprise.
 */
export const AccountType = Schema.Literals(["User", "Organization", "Missing", "Unknown"]);
export type AccountType = typeof AccountType.Type;

/** A GitHub user or organization, identified by its login. */
export class GitHubAccount extends Schema.Class<
  GitHubAccount,
  Brand.Brand<"@usine/github/account/GitHubAccount">
>("@usine/github/GitHubAccount")({
  /** The login in GitHub's casing when GitHub returned the account, else as requested. */
  login: Schema.NonEmptyString,
  type: AccountType,
}) {}

const UserResponse = Schema.Struct({ login: Schema.NonEmptyString, type: Schema.String });

/**
 * Reads `GET /users/{login}`; never fails. Sends `token` when present; without it, the request
 * counts against GitHub's unauthenticated limit of 60 requests an hour. Any failure other than
 * 404 logs a warning and returns `Unknown`.
 */
export const readAccount = Effect.fn("readAccount")(
  function* (login: string, token: Option.Option<Redacted.Redacted<string>>) {
    yield* Effect.annotateCurrentSpan({ login, authenticated: Option.isSome(token) });
    const http = yield* HttpClient.HttpClient;
    const response = yield* http
      .execute(
        HttpClientRequest.get(`${API_ROOT}/users/${encodeURIComponent(login)}`).pipe(
          Option.match(token, { onNone: () => anonymous, onSome: authorized }),
        ),
      )
      .pipe(Effect.mapError((error) => transportError("read-account", error)));
    if (response.status === 404) {
      yield* Effect.logDebug("GitHub has no account with this login", { login });
      return GitHubAccount.make({ login, type: "Missing" });
    }
    if (response.status !== 200) {
      const now = yield* Clock.currentTimeMillis;
      return yield* statusError("read-account", response, now);
    }
    const user = yield* HttpClientResponse.schemaBodyJson(UserResponse)(response).pipe(
      Effect.mapError((error) => invalidResponse("read-account", error.message)),
    );
    return user.type === "User" || user.type === "Organization"
      ? GitHubAccount.make({ login: user.login, type: user.type })
      : GitHubAccount.make({ login: user.login, type: "Unknown" });
  },
  (effect, login) =>
    effect.pipe(
      Effect.timeout(READ_TIMEOUT),
      Effect.catch((error) =>
        Effect.logWarning("Could not read the GitHub account type", {
          login,
          errorTag: error._tag,
          message: error.message,
        }).pipe(Effect.as(GitHubAccount.make({ login, type: "Unknown" }))),
      ),
    ),
);

/** The distinct owners of `repositories`, compared without case, in first-seen order. */
export const repositoryOwners = (
  repositories: ReadonlyArray<RepositoryName>,
): ReadonlyArray<string> => {
  const owners = new Map<string, string>();
  for (const repository of repositories) {
    const { owner } = splitRepositoryName(repository);
    if (!owners.has(owner.toLowerCase())) owners.set(owner.toLowerCase(), owner);
  }
  return [...owners.values()];
};
