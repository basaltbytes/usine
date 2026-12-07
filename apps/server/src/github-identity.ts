import type { UsineConfig } from "@usine/config/factory";
import {
  type AppAuthenticationError,
  type AppCredentials,
  type AppSlug,
  GitHubApp,
} from "@usine/github/github-app";
import { type GitHubError, GitHubIdentity, IdentityKind } from "@usine/github/identity";
import { appRuntimeGitHub, type RuntimeGitHub } from "@usine/orchestrator/runtime";
import { type Brand, Config, Context, Effect, Layer, Option, Schema } from "effect";

/** The error when `usine up` can't act on GitHub with a personal identity. */
export class GitHubIdentityError extends Schema.TaggedError<
  GitHubIdentityError,
  Brand.Brand<"@usine/server/github-identity/GitHubIdentityError">
>("@usine/server/GitHubIdentityError")("GitHubIdentityError", {
  /** An operator-facing explanation of what to change. */
  message: Schema.NonEmptyString,
}) {}

/**
 * Returns how `usine up` acts on GitHub: `personal` when `USINE_GITHUB_IDENTITY` is `personal`,
 * otherwise as the instance's GitHub App. The variable is undocumented.
 */
export const identityKind: Effect.Effect<IdentityKind, GitHubIdentityError> = Config.schema(
  IdentityKind,
  "USINE_GITHUB_IDENTITY",
).pipe(
  Config.withDefault("app" as const),
  Effect.mapError(() =>
    GitHubIdentityError.make({ message: "USINE_GITHUB_IDENTITY must be app or personal." }),
  ),
);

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
 * Returns why `config` can't run with a personal identity: a worker that isn't local, which would
 * receive the operator's token, or webhook hints, which need a GitHub App.
 */
export const personalIdentityRefusal = (
  config: Pick<UsineConfig, "workers" | "webhooks">,
): Option.Option<string> => {
  const remote = config.workers.find(({ kind }) => kind !== "local");
  if (remote !== undefined)
    return Option.some(
      `USINE_GITHUB_IDENTITY=personal requires every worker to be local, because attempts get your own GitHub token. Worker ${remote.name} is ${remote.kind}.`,
    );
  if (config.webhooks.mode !== "off")
    return Option.some(
      "USINE_GITHUB_IDENTITY=personal requires webhooks.mode: off, because webhook hints need a GitHub App.",
    );
  return Option.none();
};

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
 * Builds how the runtime acts on GitHub. For the App, builds the App. For a personal identity,
 * fails with `GitHubIdentityError` for a worker that isn't local, for webhook hints, or for a token
 * that it can't use, and logs a warning for each registry repository that it can't use.
 */
export const buildGitHub = Effect.fn("Up.buildGitHub")(function* (
  choice: GitHubChoice,
  config: Pick<UsineConfig, "repos" | "workers" | "webhooks">,
  layers: GitHubLayers,
) {
  if (choice._tag === "App") {
    const built = yield* Layer.build(layers.app(choice.credentials));
    return appRuntimeGitHub(Context.get(built, GitHubApp), choice.credentials.appId);
  }
  const refusal = personalIdentityRefusal(config);
  if (Option.isSome(refusal)) {
    yield* Effect.logError("Refused the personal GitHub identity", { message: refusal.value });
    return yield* GitHubIdentityError.make({ message: refusal.value });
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
  yield* reportRepositoryAccess(Context.get(built, GitHubIdentity), config);
  const github: RuntimeGitHub = { identity: Layer.succeedContext(built), app: Option.none() };
  return github;
});
