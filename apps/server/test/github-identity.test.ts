import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { IssueTrigger } from "@usine/config/trigger";
import { Source } from "@usine/expression/expression-engine";
import { LoopName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { WriterAccount, WriterAccountId } from "@usine/core/worker";
import {
  AppCredentials,
  AppId,
  AppSlug,
  GitHubApp,
  Installation,
  InstallationId,
  PrivateKey,
} from "@usine/github/github-app";
import { GitHubAccessInspector } from "@usine/github/diagnosis";
import {
  GitHubIdentity,
  GitHubTokenUnavailableError,
  PersonalWriter,
  RepositoryUnreachableError,
} from "@usine/github/identity";
import { ConfigProvider, Context, Effect, Layer, Logger, Option, Redacted, Schema } from "effect";
import {
  buildGitHub,
  type GitHubLayers,
  identityKind,
  personalIdentityRefusal,
  reportPersonalLoops,
} from "../src/github-identity.ts";

const config = (fields: Record<string, Schema.Json>) =>
  Schema.decodeEffect(UsineConfig)({ version: 1, repos: [{ name: "acme/demo" }], ...fields });

/** A loop named `name` with `permissions` whose trigger has the condition `condition`. */
const loopOf = (name: string, permissions: "read" | "write", condition: string) => ({
  name: LoopName.make(name),
  permissions,
  trigger: IssueTrigger.make({ on: "issue", if: Source.make(condition) }),
});

/** Collects the message of each warning. */
const warningsLogger = () => {
  const warnings: Array<string> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(String(Array.isArray(message) ? message[0] : message));
  });
  return { warnings, layer: Logger.layer([logger]) };
};

const credentials = AppCredentials.make({
  appId: AppId.make(4242),
  privateKey: Redacted.make(
    PrivateKey.make("-----BEGIN PRIVATE KEY-----\nunused\n-----END PRIVATE KEY-----\n"),
  ),
});

/**
 * Layers whose App is `usine-acme`, and whose personal identity can't use `acme/demo`, or fails
 * with `personalFailure`. Records the former Apps that each personal identity got.
 */
const fakeLayers = (
  personalFailure: Option.Option<GitHubTokenUnavailableError> = Option.none(),
) => {
  const personal: Array<ReadonlyArray<string>> = [];
  const layers: GitHubLayers = {
    app: () =>
      Layer.merge(
        Layer.mock(GitHubApp)({
          installation: Effect.succeed(
            Installation.make({
              id: InstallationId.make(1),
              accountLogin: "acme",
              appSlug: AppSlug.make("usine-acme"),
              workflows: "granted",
              checks: "granted",
            }),
          ),
        }),
        Layer.mock(GitHubAccessInspector)({}),
      ),
    personal: (formerApps) => {
      personal.push(formerApps);
      return Option.match(personalFailure, {
        onSome: (error) => Layer.effect(GitHubIdentity, Effect.fail(error)),
        onNone: () =>
          Layer.mock(GitHubIdentity)({
            kind: "personal",
            writer: Effect.succeed(
              PersonalWriter.make({
                account: WriterAccount.make({
                  login: OperatorLogin.make("octocat"),
                  id: WriterAccountId.make(583231),
                }),
              }),
            ),
            repositoryAccess: (registry) =>
              Effect.succeed(
                registry.map((repository) =>
                  RepositoryUnreachableError.make({
                    repository,
                    reason: "not-found",
                    message: `octocat can't read ${repository}: GitHub returned 404.`,
                  }),
                ),
              ),
          }),
      });
    },
  };
  return { layers, personal };
};

describe("buildGitHub", () => {
  it.effect("acts as the App from its credentials, and builds no personal identity", () =>
    Effect.gen(function* () {
      const { layers, personal } = fakeLayers();
      const decoded = yield* config({});
      const github = yield* buildGitHub({ _tag: "App", credentials }, decoded, layers);
      assert.isTrue(Option.isSome(github.app));
      if (Option.isSome(github.app)) assert.strictEqual(github.app.value.id, 4242);
      assert.deepStrictEqual(personal, []);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "selects the personal identity with no App, keeps a former App's check runs, and warns about each repository it can't use",
    () =>
      Effect.gen(function* () {
        const { layers, personal } = fakeLayers();
        const { warnings, layer } = warningsLogger();
        const decoded = yield* config({});
        const github = yield* buildGitHub(
          { _tag: "Personal", former: Option.some(credentials) },
          decoded,
          layers,
        ).pipe(Effect.provide(layer));
        assert.isTrue(Option.isNone(github.app));
        assert.deepStrictEqual(personal, [["usine-acme"]]);
        const built = yield* Layer.build(github.identity);
        const identity = Context.get(built, GitHubIdentity);
        const [access] = yield* identity.repositoryAccess([RepositoryName.make("acme/demo")]);
        assert.strictEqual(access?._tag, "RepositoryUnreachableError");
        assert.include(warnings, "The personal GitHub identity can't use a registry repository");
      }).pipe(Effect.scoped),
  );

  it.effect("warns that Attempts use the operator's token", () =>
    Effect.gen(function* () {
      const { layers } = fakeLayers();
      const { warnings, layer } = warningsLogger();
      const decoded = yield* config({});
      yield* buildGitHub({ _tag: "Personal", former: Option.none() }, decoded, layers).pipe(
        Effect.provide(layer),
      );
      assert.include(
        warnings,
        "Attempts use the GitHub token of octocat: it has access to every repository that octocat can access, and it doesn't expire",
      );
    }).pipe(Effect.scoped),
  );
  it.effect("refuses a worker that isn't local before it reads the operator's token", () =>
    Effect.gen(function* () {
      const { layers, personal } = fakeLayers();
      const decoded = yield* config({
        workers: [{ name: "build", kind: "ssh", destination: "usine@203.0.113.7", root: "/work" }],
      });
      const error = yield* buildGitHub(
        { _tag: "Personal", former: Option.none() },
        decoded,
        layers,
      ).pipe(Effect.flip);
      assert.strictEqual(error._tag, "GitHubIdentityError");
      assert.deepStrictEqual(personal, []);
    }).pipe(Effect.scoped),
  );

  it.effect("stops with the reason when the token can't be used", () =>
    Effect.gen(function* () {
      const message =
        "gh isn't signed in to github.com. Run gh auth login as the user that runs usine.";
      const signedOut = GitHubTokenUnavailableError.make({
        source: "gh",
        reason: "gh-signed-out",
        message,
      });
      const { layers } = fakeLayers(signedOut.pipe(Option.some));
      const decoded = yield* config({});
      const error = yield* buildGitHub(
        { _tag: "Personal", former: Option.none() },
        decoded,
        layers,
      ).pipe(Effect.flip);
      assert.strictEqual(error._tag, "GitHubIdentityError");
      assert.strictEqual(error.message, message);
    }).pipe(Effect.scoped),
  );
});

describe("identityKind", () => {
  it.effect.each([
    { case: "without the variable", env: {}, expected: "app" },
    { case: "for app", env: { USINE_GITHUB_IDENTITY: "app" }, expected: "app" },
    { case: "for personal", env: { USINE_GITHUB_IDENTITY: "personal" }, expected: "personal" },
  ])("reads USINE_GITHUB_IDENTITY $case", ({ env, expected }) =>
    Effect.gen(function* () {
      const kind = yield* identityKind.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
      );
      assert.strictEqual(kind, expected);
    }),
  );

  it.effect("refuses another value", () =>
    Effect.gen(function* () {
      const error = yield* identityKind.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { USINE_GITHUB_IDENTITY: "user" } }),
        ),
        Effect.flip,
      );
      assert.strictEqual(error.message, "USINE_GITHUB_IDENTITY must be app or personal.");
    }),
  );
});

describe("personalIdentityRefusal", () => {
  it.effect("accepts local workers with webhooks off", () =>
    Effect.gen(function* () {
      const accepted = yield* config({ workers: [{ name: "laptop", kind: "local" }] });
      assert.isTrue(Option.isNone(personalIdentityRefusal(accepted)));
    }),
  );

  it.effect("refuses a worker that isn't local, which would receive the operator's token", () =>
    Effect.gen(function* () {
      const refused = yield* config({
        workers: [{ name: "build", kind: "ssh", destination: "usine@203.0.113.7", root: "/work" }],
      });
      assert.deepStrictEqual(
        personalIdentityRefusal(refused),
        Option.some(
          "USINE_GITHUB_IDENTITY=personal requires every worker to be local, because attempts get your own GitHub token. Worker build is ssh.",
        ),
      );
    }),
  );

  it.effect("refuses webhook hints, which need a GitHub App", () =>
    Effect.gen(function* () {
      const refused = yield* config({ webhooks: { mode: "deliveries" } });
      assert.deepStrictEqual(
        personalIdentityRefusal(refused),
        Option.some(
          "USINE_GITHUB_IDENTITY=personal requires webhooks.mode: off, because webhook hints need a GitHub App.",
        ),
      );
    }),
  );
});

describe("reportPersonalLoops", () => {
  it.effect(
    "warns about the loops with permissions: read and the loops whose condition reads actors or authors",
    () =>
      Effect.gen(function* () {
        const { warnings, layer } = warningsLogger();
        yield* reportPersonalLoops([
          loopOf("acme/review", "read", 'item.state == "OPEN"'),
          loopOf("acme/implement", "write", 'item.author.login != "octocat"'),
          loopOf("acme/triage", "write", 'item.state == "OPEN"'),
        ]).pipe(Effect.provide(layer));
        assert.deepStrictEqual(warnings, [
          "Loops with permissions: read use the same token; only the pre-push hook stops their pushes, and nothing stops their writes through the GitHub API",
          "Loop conditions that read label actors or authors can't tell your changes from usine's with a personal identity; their if conditions match usine's own changes too",
        ]);
      }),
  );

  it.effect("warns about no loop that can push and reads no actor or author", () =>
    Effect.gen(function* () {
      const { warnings, layer } = warningsLogger();
      yield* reportPersonalLoops([loopOf("acme/implement", "write", 'item.state == "OPEN"')]).pipe(
        Effect.provide(layer),
      );
      assert.deepStrictEqual(warnings, []);
    }),
  );
});
