import type { UsineConfig } from "@usine/config/factory";
import type { LoopFile } from "@usine/config/loop";
import { GitHubUserId } from "@usine/core/access";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import type { OperatorLogin } from "@usine/core/operator";
import { isBotLogin } from "@usine/core/worker";
import {
  type AppAuthenticationError,
  type AppCredentials,
  type AppSlug,
  GitHubApp,
} from "@usine/github/github-app";
import { GitHubAccessInspector } from "@usine/github/diagnosis";
import { type GitHubError, GitHubIdentity, readsActors } from "@usine/github/identity";
import type { EnvironmentCredentialsError, SecretsFileError } from "@usine/github/local-secrets";
import { appRuntimeGitHub, type RuntimeGitHub } from "@usine/orchestrator/runtime";
import { type Brand, Context, Effect, Layer, Option, Result, Schema, type Scope } from "effect";
import { Authentication } from "./auth/authentication.ts";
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
  /** The App and the inspector of its access. */
  readonly app: (
    credentials: AppCredentials,
  ) => Layer.Layer<GitHubApp | GitHubAccessInspector, AppAuthenticationError>;
  readonly personal: (
    formerApps: ReadonlyArray<AppSlug>,
  ) => Layer.Layer<GitHubIdentity, GitHubError>;
}

/**
 * Returns what to tell the operator when usine can't act on GitHub with a personal identity: the
 * message of a token that it can't use, or why it couldn't read the token's account.
 */
export const personalFailure = (error: GitHubError): string =>
  error._tag === "GitHubTokenUnavailableError"
    ? error.message
    : `Could not read the account of the personal GitHub token: ${error.message}`;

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
export const buildGitHub = (
  choice: GitHubChoice,
  config: Pick<UsineConfig, "repos">,
  layers: GitHubLayers,
): Effect.Effect<RuntimeGitHub, AppAuthenticationError | GitHubIdentityError, Scope.Scope> =>
  choice._tag === "App"
    ? buildApp(choice.credentials, layers)
    : buildPersonal(choice.former, config, layers);

/** Builds the App of `credentials`. */
const buildApp = Effect.fn("Up.buildApp")(function* (
  credentials: AppCredentials,
  layers: GitHubLayers,
) {
  const built = yield* Layer.build(layers.app(credentials));
  return appRuntimeGitHub({
    app: Context.get(built, GitHubApp),
    id: credentials.appId,
    inspector: Context.get(built, GitHubAccessInspector),
  });
});

/** Builds a personal identity, with the App of `former` credentials as its former App. */
const buildPersonal = Effect.fn("Up.buildPersonal")(function* (
  former: Option.Option<AppCredentials>,
  config: Pick<UsineConfig, "repos">,
  layers: GitHubLayers,
) {
  const owned = yield* formerApps(former, layers);
  const built = yield* Layer.build(layers.personal(owned)).pipe(
    Effect.tapError((error) =>
      Effect.logError("Could not act on GitHub with a personal identity", {
        errorTag: error._tag,
        message: error.message,
      }),
    ),
    Effect.mapError((error) => GitHubIdentityError.make({ message: personalFailure(error) })),
  );
  const identity = Context.get(built, GitHubIdentity);
  yield* reportRepositoryAccess(identity, config);
  yield* reportTokenScope(identity);
  const github: RuntimeGitHub = { identity: Layer.succeedContext(built), app: Option.none() };
  return github;
});

/** Why `usine up` serves setup mode instead of the runtime. */
type SetupCause = EnvironmentCredentialsError | SecretsFileError | GitHubIdentityError;

/**
 * Prepares how the runtime acts on GitHub as `identity`, or returns why setup mode serves instead:
 * the App has no `credentials`, or usine can't use the token of a personal identity. Builds a
 * personal identity now, with the App of `credentials` as its former App; the returned effect
 * builds the App when the runtime starts.
 */
export const prepareGitHub = Effect.fn("Up.prepareGitHub")(function* (
  identity: GitHubIdentityKind,
  credentials: Result.Result<AppCredentials, EnvironmentCredentialsError | SecretsFileError>,
  config: Pick<UsineConfig, "repos">,
  layers: GitHubLayers,
) {
  yield* Effect.annotateCurrentSpan({ identity });
  if (identity === "app") {
    const app: PreparedGitHub = Result.map(credentials, (value) => buildApp(value, layers));
    return app;
  }
  const built = yield* buildPersonal(Result.getSuccess(credentials), config, layers).pipe(
    Effect.result,
  );
  const personal: PreparedGitHub = Result.map(built, Effect.succeed);
  return personal;
});

/** How the runtime acts on GitHub, built when the runtime starts, or why setup mode serves. */
type PreparedGitHub = Result.Result<
  Effect.Effect<RuntimeGitHub, AppAuthenticationError, Scope.Scope>,
  SetupCause
>;

/**
 * Returns the account of a personal `identity`, which becomes the only member who can sign in.
 * Fails with `GitHubIdentityError` when the token belongs to a bot.
 */
export const personalAccount = Effect.fn("Up.personalAccount")(function* (
  identity: GitHubIdentity["Service"],
) {
  const writer = yield* identity.writer.pipe(
    Effect.mapError((error) =>
      GitHubIdentityError.make({
        message: `Could not read the account of the personal GitHub token: ${error.message}`,
      }),
    ),
  );
  const { login, id } = writer.account;
  yield* Effect.annotateCurrentSpan({ memberId: id, login });
  if (isBotLogin(login))
    return yield* GitHubIdentityError.make({
      message: `The personal GitHub token belongs to the bot ${login}; use the token of your own account.`,
    });
  return GitHubUser.make({ login, id: GitHubUserId.make(id) });
});

/**
 * Returns the account of a personal `identity`, the only member who can sign in, or `None` for the
 * App identity. Warns when `operator` names another login, since the account becomes the instance
 * admin instead.
 */
const soleMemberOf = Effect.fn("Up.soleMemberOf")(function* (
  identity: GitHubIdentity["Service"],
  operator: Option.Option<OperatorLogin>,
) {
  if (identity.kind !== "personal") return Option.none<GitHubUser>();
  const account = yield* personalAccount(identity);
  const { login } = account;
  if (Option.exists(operator, (named) => named.toLowerCase() !== login.toLowerCase()))
    yield* Effect.logWarning(
      "usine.yaml names another operator, but only the account of the personal identity can sign in and is the instance admin",
      { operator: Option.getOrUndefined(operator), login },
    );
  return Option.some(account);
});

/**
 * Makes the account of a personal `identity` the instance admin and the only member who can sign
 * in, or lets every member sign in with the App identity. Fails with `GitHubIdentityError` for the
 * token of a bot, or when the account can't be made a member. `usine up` runs it before it serves
 * any route.
 */
export const admitSoleMember = Effect.fn("Up.admitSoleMember")(function* (
  identity: GitHubIdentity["Service"],
  operator: Option.Option<OperatorLogin>,
) {
  const authentication = yield* Authentication;
  const sole = yield* soleMemberOf(identity, operator);
  yield* authentication.setSoleMember(sole).pipe(
    Effect.mapError((error) =>
      GitHubIdentityError.make({
        message: `Could not make the account of the personal GitHub identity the instance admin: ${error.message}`,
      }),
    ),
  );
});
