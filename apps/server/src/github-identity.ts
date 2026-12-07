import type { UsineConfig } from "@usine/config/factory";
import type { LoopFile } from "@usine/config/loop";
import { GitHubUserId } from "@usine/core/access";
import type { OperatorLogin } from "@usine/core/operator";
import { isBotLogin } from "@usine/core/worker";
import {
  type AppAuthenticationError,
  type AppCredentials,
  type AppSlug,
  GitHubApp,
} from "@usine/github/github-app";
import { type GitHubError, GitHubIdentity, readsActors } from "@usine/github/identity";
import { gitHubIdentityView, OperatorHttpError } from "@usine/orchestrator/operator/http";
import { appRuntimeGitHub, type RuntimeGitHub } from "@usine/orchestrator/runtime";
import { type Brand, Context, Effect, Layer, Option, Schema } from "effect";
import { GitHubUser } from "./auth/model.ts";

/** The error when `usine up` can't act on GitHub with a personal identity. */
export class GitHubIdentityError extends Schema.TaggedError<
  GitHubIdentityError,
  Brand.Brand<"@usine/server/github-identity/GitHubIdentityError">
>("@usine/server/GitHubIdentityError")("GitHubIdentityError", {
  /** An operator-facing explanation of what to change. */
  message: Schema.NonEmptyString,
}) {}

/**
 * How the runtime acts on GitHub: as the App of `credentials`, or as a personal identity, with the
 * credentials of a former App when the instance kept them.
 */
export type GitHubChoice =
  | { readonly _tag: "App"; readonly credentials: AppCredentials }
  | { readonly _tag: "Personal"; readonly former: Option.Option<AppCredentials> };

/** The layers that `buildGitHub` builds the App and a personal identity from. */
export interface GitHubLayers {
  readonly app: (credentials: AppCredentials) => Layer.Layer<GitHubApp, AppAuthenticationError>;
  readonly personal: (
    formerApps: ReadonlyArray<AppSlug>,
  ) => Layer.Layer<GitHubIdentity, GitHubError>;
}

/**
 * Returns the Apps whose check runs stay usine's own with a personal identity: the App of
 * `credentials`, when its installation answers within 20 seconds.
 */
const formerApps = Effect.fn("Up.formerApps")(function* (
  credentials: Option.Option<AppCredentials>,
  layers: GitHubLayers,
) {
  if (Option.isNone(credentials)) return [];
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const built = yield* Layer.build(layers.app(credentials.value));
      const installation = yield* Context.get(built, GitHubApp).installation;
      return [installation.appSlug];
    }),
  ).pipe(
    Effect.timeout("20 seconds"),
    Effect.tapError((error) =>
      Effect.logWarning(
        "Could not read the former GitHub App; CI states include the check runs it posted",
        { errorTag: error._tag, message: error.message },
      ),
    ),
    Effect.orElseSucceed((): ReadonlyArray<AppSlug> => []),
  );
});

/** Logs a warning for each registry repository that `identity` can't use. */
const reportRepositoryAccess = Effect.fn("Up.reportRepositoryAccess")(function* (
  identity: GitHubIdentity["Service"],
  config: Pick<UsineConfig, "repos">,
) {
  const registry = config.repos.map(({ name }) => name);
  const access = yield* identity.repositoryAccess(registry).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not check the access of the personal GitHub identity", {
        errorTag: error._tag,
        message: error.message,
      }),
    ),
    Effect.orElseSucceed(() => []),
  );
  for (const result of access) {
    if (result._tag === "RepositoryUnreachableError")
      yield* Effect.logWarning("The personal GitHub identity can't use a registry repository", {
        repository: result.repository,
        reason: result.reason,
        message: result.message,
      });
  }
});

/**
 * Logs that Attempts get the operator's own token instead of a token for one repository that
 * expires within an hour.
 */
const reportTokenScope = Effect.fn("Up.reportTokenScope")(function* (
  identity: GitHubIdentity["Service"],
) {
  const writer = yield* identity.writer.pipe(
    Effect.tapError((error) =>
      Effect.logWarning(
        "Could not read the account of the personal GitHub identity; startup names no token scope",
        { errorTag: error._tag, message: error.message },
      ),
    ),
    Effect.option,
  );
  if (Option.isNone(writer)) return;
  const { login } = writer.value.account;
  yield* Effect.logWarning(
    `Attempts use the GitHub token of ${login}: it has access to every repository that ${login} can access, and it doesn't expire`,
    { login },
  );
});

/**
 * Logs, for a personal identity, the `loops` that the operator's token makes riskier: those with
 * `permissions: read`, which only the pre-push hook keeps from pushing, and those whose `if`
 * condition reads label actors or authors, which can't tell the operator's changes from usine's.
 * `usine up` runs it on the configuration at startup and after each reload.
 */
export const reportPersonalLoops = Effect.fn("Up.reportPersonalLoops")(function* (
  loops: ReadonlyArray<Pick<LoopFile, "name" | "permissions" | "trigger">>,
) {
  const readOnly = loops.filter(({ permissions }) => permissions === "read");
  if (readOnly.length > 0)
    yield* Effect.logWarning(
      "Loops with permissions: read use the same token; only the pre-push hook stops their pushes, and nothing stops their writes through the GitHub API",
      { loops: readOnly.map(({ name }) => name).join(", ") },
    );
  const actorConditions = loops.filter(
    ({ trigger }) => trigger.if !== undefined && readsActors(trigger.if),
  );
  if (actorConditions.length > 0)
    yield* Effect.logWarning(
      "Loop conditions that read label actors or authors can't tell your changes from usine's with a personal identity; their if conditions match usine's own changes too",
      { loops: actorConditions.map(({ name }) => name).join(", ") },
    );
  if (readOnly.length === 0 && actorConditions.length === 0)
    yield* Effect.logDebug("No loop relies on read-only access or on label actors and authors", {
      loops: loops.length,
    });
});

/**
 * Builds how the runtime acts on GitHub. For the App, builds the App. For a personal identity,
 * fails with `GitHubIdentityError` for a token that it can't use, logs a warning for each registry
 * repository that it can't use, and warns that Attempts get the operator's own token.
 * Configuration validation already refuses a personal identity with a worker that isn't local or
 * with webhook hints.
 */
export const buildGitHub = Effect.fn("Up.buildGitHub")(function* (
  choice: GitHubChoice,
  config: Pick<UsineConfig, "repos">,
  layers: GitHubLayers,
) {
  if (choice._tag === "App") {
    const built = yield* Layer.build(layers.app(choice.credentials));
    return appRuntimeGitHub(Context.get(built, GitHubApp), choice.credentials.appId);
  }
  const owned = yield* formerApps(choice.former, layers);
  const built = yield* Layer.build(layers.personal(owned)).pipe(
    Effect.tapError((error) =>
      Effect.logError("Could not act on GitHub with a personal identity", {
        errorTag: error._tag,
        message: error.message,
      }),
    ),
    Effect.mapError((error) =>
      GitHubIdentityError.make({
        message:
          error._tag === "GitHubTokenUnavailableError"
            ? error.message
            : `Could not read the account of the personal GitHub token: ${error.message}`,
      }),
    ),
  );
  const identity = Context.get(built, GitHubIdentity);
  yield* reportRepositoryAccess(identity, config);
  yield* reportTokenScope(identity);
  const github: RuntimeGitHub = { identity: Layer.succeedContext(built), app: Option.none() };
  return github;
});

/**
 * Returns the account of a personal `identity`, the only member who can sign in, or `None` for the
 * App identity. Warns when `operator` names another login, since the account becomes the instance
 * admin instead.
 */
export const personalAccount = Effect.fn("Up.personalAccount")(function* (
  identity: GitHubIdentity["Service"],
  operator: Option.Option<OperatorLogin>,
) {
  if (identity.kind !== "personal") return Option.none<GitHubUser>();
  const writer = yield* identity.writer.pipe(
    Effect.mapError((error) =>
      GitHubIdentityError.make({
        message: `Could not read the account of the personal GitHub token: ${error.message}`,
      }),
    ),
  );
  const { login, id } = writer.account;
  if (isBotLogin(login))
    return yield* GitHubIdentityError.make({
      message: `The personal GitHub token belongs to the bot ${login}; use the token of your own account.`,
    });
  if (Option.exists(operator, (named) => named.toLowerCase() !== login.toLowerCase()))
    yield* Effect.logWarning(
      "usine.yaml names another operator, but only the account of the personal identity can sign in and is the instance admin",
      { operator: Option.getOrUndefined(operator), login },
    );
  return Option.some(GitHubUser.make({ login, id: GitHubUserId.make(id) }));
});

const identityUnavailable = (message: string) =>
  OperatorHttpError.make({ error: "BackendUnavailableError", message });

/** Serves `GET /api/github`: how the instance acts on GitHub, from the runtime's identity. */
export const gitHubIdentityRead = Effect.fn("Http.gitHubIdentity")(function* () {
  const identity = yield* Effect.serviceOption(GitHubIdentity);
  if (Option.isNone(identity)) {
    yield* Effect.logInfo("The GitHub identity is unavailable in setup mode");
    return yield* identityUnavailable(
      "The GitHub identity is unavailable until setup connects GitHub.",
    );
  }
  return yield* gitHubIdentityView(identity.value).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not read the GitHub identity", {
        errorTag: error._tag,
        message: error.message,
      }),
    ),
    Effect.mapError((error) =>
      identityUnavailable(`Could not read the GitHub identity: ${error.message}`),
    ),
  );
});
