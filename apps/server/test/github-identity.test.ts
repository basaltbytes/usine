import { testViewer } from "./support/viewer.ts";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { Trigger } from "@usine/config/stream";
import { StreamName } from "@usine/core/plugin";
import { Source } from "@usine/expression/expression-engine";
import { LoopName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { BotLogin, WriterAccount, WriterAccountId } from "@usine/core/worker";
import {
  administratorPermissions,
  GitHubUserId,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
} from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { Operator } from "@usine/orchestrator/operator";
import { GitHubAccessView } from "@usine/api/github";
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
import { EnvironmentCredentialsError } from "@usine/github/local-secrets";
import {
  AppWriter,
  GitHubIdentity,
  GitHubTokenUnavailableError,
  PersonalWriter,
  RepositoryUnreachableError,
} from "@usine/github/identity";
import { Context, Effect, Layer, Logger, Option, Redacted, Result, Schema } from "effect";
import { HttpRouter } from "effect/http";
import {
  admitSoleMember,
  buildGitHub,
  prepareGitHub,
  GitHubIdentityError,
  type GitHubLayers,
  reportPersonalLoops,
} from "../src/github-identity.ts";
import { Authentication } from "../src/auth/authentication.ts";
import { GitHubUser, type Member } from "../src/auth/model.ts";
import { alice, authFixture } from "./auth/fixture.ts";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs } from "./streams.ts";

const config = (fields: Record<string, Schema.Json>) =>
  Schema.decodeEffect(UsineConfig)({ version: 1, repos: [{ name: "acme/demo" }], ...fields });

/** A loop named `name` with `permissions` whose trigger has the condition `condition`. */
const loopOf = (name: string, permissions: "read" | "write", condition: string) => ({
  name: LoopName.make(name),
  permissions,
  trigger: Trigger.make({ on: StreamName.make("github.issue"), if: Source.make(condition) }),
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
              statuses: "granted",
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
                source: "gh",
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

describe("prepareGitHub", () => {
  const missing = Result.fail(
    EnvironmentCredentialsError.make({ message: "USINE_GITHUB_APP_ID is not set." }),
  );

  it.effect("serves setup mode, instead of stopping, when usine can't use the token", () =>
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
      const prepared = yield* prepareGitHub("personal", missing, decoded, layers);
      assert.isTrue(Result.isFailure(prepared));
      if (Result.isFailure(prepared)) {
        assert.strictEqual(prepared.failure._tag, "GitHubIdentityError");
        assert.strictEqual(prepared.failure.message, message);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("builds a personal identity before the runtime starts, without App credentials", () =>
    Effect.gen(function* () {
      const { layers, personal } = fakeLayers();
      const decoded = yield* config({});
      const prepared = yield* prepareGitHub("personal", missing, decoded, layers);
      assert.deepStrictEqual(personal, [[]]);
      assert.isTrue(Result.isSuccess(prepared));
      if (Result.isSuccess(prepared)) {
        const github = yield* prepared.success;
        assert.isTrue(Option.isNone(github.app));
      }
    }).pipe(Effect.scoped),
  );

  it.effect("serves setup mode without App credentials, and builds the App only when asked", () =>
    Effect.gen(function* () {
      const { layers, personal } = fakeLayers();
      const decoded = yield* config({});
      const setup = yield* prepareGitHub("app", missing, decoded, layers);
      assert.isTrue(Result.isFailure(setup));
      const prepared = yield* prepareGitHub("app", Result.succeed(credentials), decoded, layers);
      assert.isTrue(Result.isSuccess(prepared));
      if (Result.isSuccess(prepared)) {
        const github = yield* prepared.success;
        assert.isTrue(Option.isSome(github.app));
      }
      assert.deepStrictEqual(personal, []);
    }).pipe(Effect.scoped),
  );
});

/** A personal identity mock that acts as `login`, whose token comes from `source`. */
const personalIdentity = (login: string, source: "gh" | "environment" = "gh") =>
  Layer.mock(GitHubIdentity)({
    kind: "personal",
    writer: Effect.succeed(
      PersonalWriter.make({
        account: WriterAccount.make({
          login: OperatorLogin.make(login),
          id: WriterAccountId.make(583231),
        }),
        source,
      }),
    ),
  });

describe("admitSoleMember", () => {
  /** Runs `admitSoleMember` for `identity` against the sign-in of a fixture with `members`. */
  const admit = (
    identity: Layer.Layer<GitHubIdentity>,
    operator: Option.Option<OperatorLogin>,
    members: ReadonlyArray<Member> = [],
  ) =>
    Effect.gen(function* () {
      const services = yield* authFixture(members);
      const service = yield* Effect.provide(Effect.service(GitHubIdentity), identity);
      const result = yield* admitSoleMember(service, operator).pipe(
        Effect.provideService(Authentication, services.authentication),
        Effect.result,
      );
      return { ...services, result };
    });

  it.effect("enrolls the token's account when there are no members, and lets only it sign in", () =>
    Effect.gen(function* () {
      const { warnings, layer } = warningsLogger();
      const { authentication, store, result } = yield* admit(
        personalIdentity("octocat"),
        Option.none(),
      ).pipe(Effect.provide(layer));
      assert.isTrue(Result.isSuccess(result));
      const members = yield* store.members;
      assert.deepStrictEqual(
        members.map(({ id, login, personalIdentity }) => ({ id, login, personalIdentity })),
        [
          {
            id: GitHubUserId.make(583231),
            login: OperatorLogin.make("octocat"),
            personalIdentity: true,
          },
        ],
      );
      const sole = yield* authentication.soleMember;
      assert.deepStrictEqual(
        sole,
        Option.some(
          GitHubUser.make({ login: OperatorLogin.make("octocat"), id: GitHubUserId.make(583231) }),
        ),
      );
      const link = yield* authentication.link;
      const signedIn = yield* authentication.consumeLink(
        new URLSearchParams(new URL(link).hash.slice(1)).get("link") ?? "",
        Option.none(),
      );
      const access = yield* authentication.authenticate(Redacted.value(signedIn.secret));
      assert.equal(Option.getOrNull(access.member)?.login, "octocat");
      assert.deepStrictEqual(warnings, []);
    }).pipe(Effect.scoped),
  );

  it.effect("warns when usine.yaml names another operator", () =>
    Effect.gen(function* () {
      const { warnings, layer } = warningsLogger();
      yield* admit(personalIdentity("octocat"), Option.some(OperatorLogin.make("hubot"))).pipe(
        Effect.provide(layer),
      );
      assert.deepStrictEqual(warnings, [
        "usine.yaml names another operator, but only the account of the personal identity can sign in and is the instance admin",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses the token of a bot, which can't be a member", () =>
    Effect.gen(function* () {
      const bot = Layer.mock(GitHubIdentity)({
        kind: "personal",
        writer: Effect.succeed(
          PersonalWriter.make({
            account: WriterAccount.make({
              login: BotLogin.make("ci-helper[bot]"),
              id: WriterAccountId.make(41898282),
            }),
            source: "environment",
          }),
        ),
      });
      const { store, authentication, result } = yield* admit(bot, Option.none());
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.isTrue(Schema.is(GitHubIdentityError)(result.failure));
        assert.strictEqual(
          result.failure.message,
          "The personal GitHub token belongs to the bot ci-helper[bot]; use the token of your own account.",
        );
      }
      const members = yield* store.members;
      assert.deepStrictEqual(members, []);
      const sole = yield* authentication.soleMember;
      assert.isTrue(Option.isNone(sole));
    }).pipe(Effect.scoped),
  );

  it.effect("lets every member sign in with the App, and enrolls nobody", () =>
    Effect.gen(function* () {
      const { store, authentication, result } = yield* admit(
        Layer.mock(GitHubIdentity)({ kind: "app" }),
        Option.some(OperatorLogin.make("hubot")),
        [alice],
      );
      assert.isTrue(Result.isSuccess(result));
      const sole = yield* authentication.soleMember;
      assert.isTrue(Option.isNone(sole));
      const members = yield* store.members;
      assert.deepStrictEqual(members, [alice]);
    }).pipe(Effect.scoped),
  );
});

describe("GET /api/github", () => {
  /** Serves the operator API with `identity`, or without one as in setup mode. */
  const serve = (identity: Option.Option<Layer.Layer<GitHubIdentity>>) =>
    Effect.gen(function* () {
      const app = HttpRouter.toWebHandler(
        apiRoutes.pipe(
          Layer.provide(apiCatalogs),
          HttpRouter.provideRequest(
            Layer.mergeAll(
              Option.getOrElse(identity, () => Layer.empty),
              Layer.mock(Operator)({ viewer: testViewer() }),
              Layer.succeed(RequestPermissions, administratorPermissions),
            ),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
      const response = yield* Effect.promise(() =>
        app.handler(new Request("http://localhost/api/github")),
      );
      const body = yield* Effect.promise(() => response.json());
      return { status: response.status, body };
    });

  it.live("describes a personal identity by its login and token source, never its token", () =>
    Effect.gen(function* () {
      const response = yield* serve(personalIdentity("octocat", "environment").pipe(Option.some));
      assert.deepStrictEqual(response, {
        status: 200,
        body: { kind: "personal", login: "octocat", source: "environment" },
      });
    }).pipe(Effect.scoped),
  );

  it.live("describes the App by its slug and bot account", () =>
    Effect.gen(function* () {
      const app = Layer.mock(GitHubIdentity)({
        kind: "app",
        writer: Effect.succeed(
          AppWriter.make({
            slug: AppSlug.make("usine-acme"),
            account: WriterAccount.make({
              login: BotLogin.make("usine-acme[bot]"),
              id: WriterAccountId.make(41898282),
            }),
          }),
        ),
      });
      const response = yield* serve(app.pipe(Option.some));
      assert.deepStrictEqual(response, {
        status: 200,
        body: { kind: "app", login: "usine-acme[bot]", app: "usine-acme" },
      });
    }).pipe(Effect.scoped),
  );

  it.live("is unavailable in setup mode", () =>
    Effect.gen(function* () {
      const response = yield* serve(Option.none());
      assert.deepStrictEqual(response, {
        status: 503,
        body: {
          code: "usine.unavailable",
          data: { feature: "github_identity" },
          message: "The GitHub identity is unavailable until setup connects GitHub.",
        },
      });
    }).pipe(Effect.scoped),
  );
});

describe("GET /api/github/access", () => {
  const view = GitHubAccessView.make({ checkedAt: "2026-12-07T16:00:00.000Z", problems: [] });

  /** Requests the access check with `permissions`; the Operator answers with `view`. */
  const read = (permissions: ReadonlyArray<PermissionGrant>) =>
    Effect.gen(function* () {
      const app = HttpRouter.toWebHandler(
        apiRoutes.pipe(
          Layer.provide(apiCatalogs),
          HttpRouter.provideRequest(
            Layer.mergeAll(
              Layer.mock(Operator)({ githubAccess: Effect.succeed(view) }),
              Layer.succeed(RequestPermissions, permissions),
            ),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
      const response = yield* Effect.promise(() =>
        app.handler(new Request("http://localhost/api/github/access")),
      );
      const body = yield* Effect.promise(() => response.json());
      return { status: response.status, body };
    });

  it.live("returns the latest check to an instance admin, and refuses other members", () =>
    Effect.gen(function* () {
      const admin = yield* read(administratorPermissions);
      assert.deepStrictEqual(admin, {
        status: 200,
        body: { checkedAt: "2026-12-07T16:00:00.000Z", problems: [] },
      });
      const operator = yield* read([
        PermissionGrant.make({
          permission: "operate",
          scope: ProjectScope.make({ project: ProjectId.make("acme") }),
        }),
      ]);
      assert.strictEqual(operator.status, 403);
    }).pipe(Effect.scoped),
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
