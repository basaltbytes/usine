// @module-tag timing
import { authPageChecks } from "../support/auth-page.ts";
import { browserPage } from "../support/browser.ts";
import { plainText } from "@usine/core/message";
import { allowed } from "@usine/core/can";
import { jsonKey } from "@usine/core/json-key";
// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { generateKeyPairSync } from "node:crypto";
import { NodeServices, NodeHttpServer } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { RepositoryName } from "@usine/core/repository";
import {
  type AccessProblem,
  AccessProblemEntry,
  AppCredentialsRejected,
  AppId,
  AppIdentity,
  AppNotInstalled,
  AppOwnedByOtherAccount,
  AppRepositoryNotSelected,
  AppSlug,
  GitHubAccount,
} from "@usine/api/github";
import {
  APP_REPOSITORY_PERMISSIONS,
  REQUIRED_REPOSITORY_PERMISSIONS,
} from "@usine/github/github-app";
import { GITHUB_APP_SECRETS_PATH, loadLocalSecrets } from "@usine/github/local-secrets";
import { GitHubTokenUnavailableError } from "@usine/github/identity";
import { PersonalToken, personalIdentityLayer } from "@usine/github/identity/personal";
import {
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import { InstanceScope, permits, RequestPermissions } from "@usine/core/access";
import { ActingMember, localActor, OperatorLogin, type OperatorActor } from "@usine/core/operator";
import { WorkerName } from "@usine/core/worker";
import { accessProblemNotice, ConfigurationEditor } from "@usine/orchestrator/operator";
import { ConfigurationEntityView } from "@usine/api/configuration";
import {
  ConfigProvider,
  Context,
  Deferred,
  Fiber,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
  DateTime,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter } from "effect/http";
import { assert, it } from "vitest";
import { TestClock } from "effect/testing";
import { GitHubSignIn, githubSignInLayer } from "../../src/auth/github.ts";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { Setup, type SetupCaller, type SetupConfiguration } from "../../src/setup/control.ts";
import { securityMiddleware } from "../../src/security.ts";
import { alice, authFixture, bob, localSecret } from "../auth/fixture.ts";

/** Returns `problem` with its notice, as setup answers it. */
const entry = (problem: AccessProblem) =>
  AccessProblemEntry.make({ problem, notice: accessProblemNotice(problem) });

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();
const conversion = {
  id: 123,
  pem,
  client_id: "Iv1.created",
  client_secret: "client-secret",
  webhook_secret: "hook-secret",
};
const emptyEnvironment = ConfigProvider.layer(ConfigProvider.fromUnknown({}));
/** The accounts that the fake GitHub knows, by lowercase login. */
const accounts = new Map([
  ["alice", { login: "alice", type: "User" }],
  ["acme", { login: "acme", type: "Organization" }],
  ["humans-connexion", { login: "Humans-Connexion", type: "Organization" }],
]);

/** The App's only installation in the fake GitHub. */
type FakeInstallation = {
  readonly account: string;
  readonly selection: "all" | "selected";
  /** The repositories that the installation lists. */
  readonly repositories: ReadonlyArray<string>;
};

const accountJson = (login: string) => accounts.get(login.toLowerCase()) ?? { login, type: "User" };

/** The operator's token in the fake GitHub, which belongs to alice. */
const personalToken = "gho_alice";
const signedOut = GitHubTokenUnavailableError.make({
  source: "gh",
  reason: "gh-signed-out",
  message: "gh isn't signed in to github.com. Run gh auth login as the user that runs usine.",
});
const local = { name: WorkerName.make("local"), kind: "local" as const };
/** The personal option while gh is signed out. */
const signedOutOption = { _tag: "PersonalUnavailable", message: signedOut.message } as const;

/** The settings entity of the fake configuration editor, at its revision. */
type SettingsEntity = { readonly value: Schema.Json; readonly number: number };

/** A revision of the settings entity that the fake configuration editor saved. */
type SavedSettings = {
  readonly value: Schema.Json;
  readonly actor: Option.Option<OperatorActor>;
  /** Whether the write had instance admin permission. */
  readonly admin: boolean;
};

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const currentDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-setup-" });
  const directory = InstanceDirectory.make(currentDirectory);
  const auth = yield* authFixture(
    [],
    alice,
    undefined,
    undefined,
    [],
    "https://usine.example.test",
    Option.some("https://app.example.test"),
  );
  let installation: FakeInstallation | undefined;
  let appOwner = "alice";
  let appStatus = 200;
  let configuration: SetupConfiguration = {
    repos: [],
    workers: [local],
    github: { identity: "app" },
  };
  let exchangeStatus = 201;
  /** What gh prints: the operator's token, or why it prints none. */
  let token: Result.Result<string, GitHubTokenUnavailableError> = Result.fail(signedOut);
  let scopes = "gist, read:org, repo, workflow";
  /** The repositories that the operator's account can push to, or only read. */
  const personalAccess = new Map<string, "push" | "read">();
  let settings: SettingsEntity = {
    value: { version: 2, github: { identity: "app" } },
    number: 1,
  };
  const saved: Array<SavedSettings> = [];
  const requests: string[] = [];
  /** Answers a request of the operator's token as GitHub would. */
  const personalRoute = (path: string): Response => {
    if (path === "/user")
      return Response.json(
        { login: "alice", id: 1 },
        { headers: { "x-oauth-scopes": scopes, etag: '"alice"' } },
      );
    const repository = /^\/repos\/(?<name>[^/]+\/[^/]+)$/u.exec(path)?.groups?.["name"];
    const access = repository === undefined ? undefined : personalAccess.get(repository);
    return access === undefined
      ? Response.json({ message: "Not Found" }, { status: 404 })
      : Response.json({ id: 9, permissions: { push: access === "push" } });
  };
  /** Answers `method` on the path of `url` as GitHub would. */
  const route = (method: string, url: URL, authorization: string | undefined): Response => {
    const path = url.pathname;
    if (authorization === `Bearer ${personalToken}`) return personalRoute(path);
    const user = /^\/users\/(?<login>[^/]+)$/u.exec(path)?.groups?.["login"];
    if (user !== undefined) {
      const account = accounts.get(decodeURIComponent(user).toLowerCase());
      return account === undefined
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : Response.json({ id: 1, ...account });
    }
    if (path.endsWith("/conversions")) return Response.json(conversion, { status: exchangeStatus });
    if (path === "/login/oauth/access_token") return Response.json({ access_token: "user-token" });
    if (path === "/app") {
      return appStatus === 200
        ? Response.json({
            slug: "created-app",
            owner: accountJson(appOwner),
            permissions: APP_REPOSITORY_PERMISSIONS,
          })
        : Response.json({ message: "Integration not found" }, { status: appStatus });
    }
    if (path === "/app/installations") {
      return Response.json(
        installation === undefined
          ? []
          : [
              {
                id: 77,
                app_slug: "created-app",
                account: accountJson(installation.account),
                repository_selection: installation.selection,
                permissions: APP_REPOSITORY_PERMISSIONS,
                suspended_at: null,
                suspended_by: null,
                html_url: `https://github.com/settings/installations/77`,
              },
            ],
      );
    }
    if (path === "/app/installation-requests") return Response.json([]);
    if (method === "POST" && path === "/app/installations/77/access_tokens") {
      return Response.json({
        token: "installation-token",
        expires_at: DateTime.formatIso(
          DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + 3600_000),
        ),
      });
    }
    if (path === "/installation/repositories") {
      const names = installation?.repositories ?? [];
      return Response.json({
        total_count: names.length,
        repositories: names.map((full_name) => ({ full_name })),
      });
    }
    if (path.startsWith("/repos/")) return Response.json({ message: "Not Found" }, { status: 404 });
    return Response.json(alice);
  };
  const client = HttpClient.make((request) => {
    requests.push(request.url);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        route(request.method, new URL(request.url), request.headers.authorization),
      ),
    );
  });
  const httpLayer = Layer.succeed(HttpClient.HttpClient, client);
  const source = loadLocalSecrets(directory).pipe(Effect.provide(NodeServices.layer));
  const githubContext = yield* source.pipe(
    githubSignInLayer,
    Layer.provide(httpLayer),
    Layer.build,
  );
  const github = Context.get(githubContext, GitHubSignIn);
  const personal = personalIdentityLayer({ formerApps: [] }).pipe(
    Layer.provide(
      Layer.succeed(PersonalToken)({
        source: "gh",
        ghVariable: Option.none(),
        read: Effect.suspend(() =>
          Result.match(token, {
            onSuccess: (value) => Effect.succeed(Redacted.make(value)),
            onFailure: Effect.fail,
          }),
        ),
      }),
    ),
    Layer.provide(httpLayer),
  );
  /** The settings entity of a configuration editor that saves each write in `saved`. */
  const editor = Layer.mock(ConfigurationEditor)({
    entity: () =>
      Effect.sync(() =>
        ConfigurationEntityView.make({
          key: ConfigurationEntityKey.make({
            kind: "settings",
            identifier: ConfigurationEntityId.make("instance"),
          }),
          value: settings.value,
          text: "version: 2\n",
          number: ConfigurationRevisionNumber.make(settings.number),
          can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
        }),
      ),
    replace: (_request, input) =>
      Effect.gen(function* () {
        assert.equal(input.expected, settings.number);
        const value = input.value ?? null;
        const identity = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            github: Schema.Struct({ identity: Schema.Literals(["app", "personal"]) }),
          }),
        )(value).pipe(Effect.orDie);
        const actor = yield* ActingMember;
        const grants = yield* RequestPermissions;
        saved.push({ value, actor, admin: permits(grants, "admin", InstanceScope.make()) });
        settings = { value, number: settings.number + 1 };
        configuration = { ...configuration, github: identity.github };
        return ConfigurationRevision.make({
          number: ConfigurationRevisionNumber.make(settings.number),
          actor,
          time: DateTime.makeUnsafe(0),
          message: Option.fromUndefinedOr(input.message),
          changes: [],
        });
      }),
  });
  const setupLayer = (mode: "setup" | "runtime") =>
    Setup.layer(
      directory,
      Effect.sync(() => configuration),
      { ...auth, github },
      mode,
      personal,
    ).pipe(Layer.provide(httpLayer), Layer.provide(editor));
  const setupContext = yield* Layer.build(setupLayer("setup"));
  const setup = Context.get(setupContext, Setup);
  const resume = Layer.build(setupLayer("setup")).pipe(
    Effect.map((context) => Context.get(context, Setup)),
  );
  const transportRoutes = Layer.mergeAll(
    securityMiddleware(auth.authentication),
    authenticatedRoutes(auth).routes,
  ).pipe(HttpRouter.provideRequest(Layer.succeed(Setup, setup)));
  const app = HttpRouter.toWebHandler(transportRoutes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
  const request = (
    path: string,
    body?: Schema.Json,
    headers: Record<string, string> = { authorization: `Bearer ${localSecret}` },
  ) =>
    Effect.promise(() => {
      const options: RequestInit = {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...headers },
      };
      if (body !== undefined) options.body = jsonKey(body);
      return app.handler(new Request(`https://usine.example.test${path}`, options));
    });
  const begin = Effect.gen(function* () {
    const response = yield* request(
      "/api/setup/manifest",
      { name: "usine test" },
      {
        authorization: `Bearer ${localSecret}`,
        origin: "https://usine.example.test",
      },
    );
    assert.equal(response.status, 200);
    const responseBody = yield* Effect.promise(() => response.json());
    const result = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ action: Schema.String, manifest: Schema.String }),
    )(responseBody);
    const state = new URL(result.action).searchParams.get("state");
    assert.ok(state);
    // The callback request carries the cookie that the manifest answer sets.
    const [cookie, ...others] = response.headers.getSetCookie();
    assert.deepEqual(others, []);
    assert.equal(
      cookie,
      `usine_app_state=${state}; Max-Age=600; Path=/api/setup; HttpOnly; Secure; SameSite=Lax`,
    );
    return { ...result, state, cookie: cookie?.split("; ")[0] ?? "" };
  });
  return {
    fs,
    directory,
    auth,
    github,
    setup,
    request,
    begin,
    requests,
    resume,
    transportRoutes,
    /** Installs the App on `account` with access to all its repositories, which are `repositories`. */
    install: (account: string, ...repositories: ReadonlyArray<string>) => {
      installation = { account, selection: "all", repositories };
    },
    /** Installs the App on `account` with access to `repositories` only. */
    select: (account: string, ...repositories: ReadonlyArray<string>) => {
      installation = { account, selection: "selected", repositories };
    },
    /** Moves the App to `account`, as a transfer on GitHub does. */
    transfer: (account: string) => {
      appOwner = account;
    },
    /** Makes GitHub refuse the App's JWT with `status`. */
    rejectApp: (status: number) => {
      appStatus = status;
    },
    register: (...names: ReadonlyArray<string>) => {
      configuration = {
        ...configuration,
        repos: names.map((name) => ({ name: RepositoryName.make(name) })),
      };
    },
    failExchange: () => {
      exchangeStatus = 503;
    },
    /** Signs gh in as alice, whose token has `granted` scopes. */
    signInToGh: (granted = "gist, read:org, repo, workflow") => {
      token = Result.succeed(personalToken);
      scopes = granted;
    },
    /** Lets alice push to `repository`, or only read it. */
    grant: (repository: string, access: "push" | "read" = "push") => {
      personalAccess.set(repository, access);
    },
    /** Sets the identity in the configuration, as `usine.yaml` does. */
    configure: (fields: Partial<SetupConfiguration>) => {
      configuration = { ...configuration, ...fields };
      settings = {
        value: { version: 2, github: { identity: configuration.github.identity } },
        number: settings.number,
      };
    },
    saved,
    /** Builds setup as the runtime serves it. */
    runtime: Layer.build(setupLayer("runtime")).pipe(
      Effect.map((context) => Context.get(context, Setup)),
    ),
  };
});
const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer.pipe(Layer.provideMerge(emptyEnvironment))),
  );

const aliceAccount = GitHubAccount.make({ login: "alice", type: "User" });
const acme = GitHubAccount.make({ login: "acme", type: "Organization" });
/** The App that the fake GitHub converts the manifest into, while `alice` owns it. */
const app = AppIdentity.make({
  slug: AppSlug.make("created-app"),
  owner: aliceAccount,
  settingsUrl: "https://github.com/settings/apps/created-app",
  installUrl: "https://github.com/apps/created-app/installations/new",
});

it("resumes all setup states, exchanges the redirect once, and saves complete owner-only secrets", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const currentStatus = yield* f.setup.status;
    assert.deepEqual(currentStatus, {
      _tag: "NoApp",
      owners: [],
      repositories: [],
      personal: signedOutOption,
      replaced: false,
    });
    assert.equal((yield* f.request("/api/setup/activate", {})).status, 409);
    const currentAvailable = yield* f.github.available;
    assert.equal(currentAvailable, false);
    const begun = yield* f.begin;
    const json1 = yield* Schema.decodeEffect(
      Schema.fromJsonString(
        Schema.Struct({
          default_permissions: Schema.Record(Schema.String, Schema.String),
          url: Schema.String,
          setup_url: Schema.String,
          redirect_url: Schema.String,
          callback_urls: Schema.Array(Schema.String),
          hook_attributes: Schema.Struct({ url: Schema.String }),
        }),
      ),
    )(begun.manifest).pipe(Effect.orDie);
    const start = yield* f.request("/api/setup/app/start?state=" + begun.state, undefined, {});
    assert.equal(start.status, 404);
    const manifest = json1;
    assert.deepEqual(manifest.default_permissions, {
      ...REQUIRED_REPOSITORY_PERMISSIONS,
      checks: "write",
      workflows: "write",
    });
    assert.equal(manifest.url, "https://app.example.test");
    assert.equal(manifest.setup_url, "https://app.example.test/setup");
    assert.equal(manifest.redirect_url, "https://usine.example.test/api/setup/callback");
    assert.deepEqual(manifest.callback_urls, ["https://usine.example.test/api/auth/callback"]);
    assert.equal(manifest.hook_attributes.url, "https://usine.example.test/webhooks/github");
    assert.equal((yield* (yield* f.resume).status)._tag, "MissingKey");
    const rejected = yield* f.request(
      `/api/setup/callback?state=${begun.state}&code=code`,
      undefined,
      {},
    );
    assert.match(rejected.headers.get("location") ?? "", /could%20not%20be%20verified/);
    assert.equal(f.requests.length, 0);
    const callback = `/api/setup/callback?state=${begun.state}&code=code`;
    const response = yield* f.request(callback, undefined, { cookie: begun.cookie });
    assert.equal(response.headers.get("location"), "https://app.example.test/setup");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.include(response.headers.get("content-security-policy") ?? "", "default-src 'none'");
    assert.match(response.headers.get("set-cookie") ?? "", /Max-Age=0/);
    const target = `${f.directory}/${GITHUB_APP_SECRETS_PATH}`;
    assert.equal((yield* f.fs.stat(target)).mode & 511, 384);
    const contents = yield* f.fs.readFileString(target);
    const json2 = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(contents).pipe(
      Effect.orDie,
    );
    assert.deepEqual(json2, {
      app_id: 123,
      private_key: pem,
      client_id: conversion.client_id,
      client_secret: conversion.client_secret,
      webhook_secret: conversion.webhook_secret,
    });
    const nextAvailable = yield* f.github.available;
    assert.equal(nextAvailable, true);
    const authorizationUrl = yield* f.github.authorizeUrl(
      "state",
      "https://usine.example.test/api/auth/callback",
    );
    assert.match(authorizationUrl, /client_id=Iv1.created/);
    const decodedValue4 = yield* f.github.web(
      "user-code",
      "https://usine.example.test/api/auth/callback",
    );
    assert.equal(decodedValue4.login, alice.login);
    const replay = yield* f.request(callback, undefined, { cookie: begun.cookie });
    assert.match(replay.headers.get("location") ?? "", /already%20completed/);
    assert.equal(f.requests.filter((url) => url.includes("/conversions")).length, 1);
    const installation = yield* (yield* f.resume).status;
    assert.deepEqual(installation, {
      _tag: "NeedsInstallation",
      problems: [entry(AppNotInstalled.make({ app, account: aliceAccount, repositories: [] }))],
    });
    f.install("alice", "alice/app");
    const nextStatus = yield* f.setup.status;
    assert.deepEqual(nextStatus, {
      _tag: "Repositories",
      signIn: true,
      github: true,
      problems: [],
    });
    yield* f.auth.store.add(alice, true);
    const updatedStatus = yield* f.setup.status;
    assert.deepEqual(updatedStatus, {
      _tag: "Repositories",
      signIn: false,
      github: true,
      problems: [],
    });
    f.register("alice/app");
    const latestStatus = yield* f.setup.status;
    assert.deepEqual(latestStatus, { _tag: "Ready", problems: [] });
    assert.equal((yield* f.request("/api/setup/manifest", { name: "overwrite" })).status, 409);
  }).pipe(run, Effect.runPromise));

it("reads each registry owner's account type from GitHub once while the App is missing", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.register("humans-connexion/OSports_Odoo", "YOUR_ORG/YOUR_REPO", "Humans-Connexion/website");
    const owners = [
      GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" }),
      GitHubAccount.make({ login: "YOUR_ORG", type: "Missing" }),
    ];
    const status = yield* f.setup.status;
    assert.deepEqual(status, {
      _tag: "NoApp",
      owners,
      repositories: [
        RepositoryName.make("humans-connexion/OSports_Odoo"),
        RepositoryName.make("YOUR_ORG/YOUR_REPO"),
        RepositoryName.make("Humans-Connexion/website"),
      ],
      personal: signedOutOption,
      replaced: false,
    });
    assert.deepEqual(f.requests, [
      "https://api.github.com/users/humans-connexion",
      "https://api.github.com/users/YOUR_ORG",
    ]);
    yield* f.begin;
    const recovering = yield* f.setup.status;
    assert.equal(recovering._tag, "MissingKey");
    if (recovering._tag === "MissingKey") assert.deepEqual(recovering.owners, owners);
    assert.equal(f.requests.length, 2);
  }).pipe(run, Effect.runPromise));

it("checks every registry repository against the installation, and blocks only when none is covered or the App can't work", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.setup.restore(jsonKey({ app_id: 123, private_key: pem }));
    // The App belongs to alice, who installed it on her own account.
    f.install("alice", "alice/sandbox");
    f.register("acme/app");
    const incident = yield* f.setup.status;
    assert.deepEqual(incident, {
      _tag: "NeedsInstallation",
      problems: [
        entry(
          AppOwnedByOtherAccount.make({
            app,
            account: acme,
            repositories: [RepositoryName.make("acme/app")],
          }),
        ),
      ],
    });
    // The App moved to acme, which installed it on one of its two registry repositories.
    f.transfer("acme");
    f.select("acme", "acme/app");
    f.register("acme/app", "acme/site");
    const notSelected = AppRepositoryNotSelected.make({
      app: AppIdentity.make({
        slug: app.slug,
        owner: acme,
        settingsUrl: "https://github.com/organizations/acme/settings/apps/created-app",
        installUrl: "https://github.com/apps/created-app/installations/new",
      }),
      repository: RepositoryName.make("acme/site"),
      account: acme,
      settingsUrl: "https://github.com/settings/installations/77",
    });
    const warned = yield* f.setup.status;
    assert.deepEqual(warned, {
      _tag: "Repositories",
      signIn: true,
      // The restored credentials have no client ID.
      github: false,
      problems: [entry(notSelected)],
    });
    yield* f.auth.store.add(alice, true);
    const ready = yield* f.setup.status;
    assert.deepEqual(ready, { _tag: "Ready", problems: [entry(notSelected)] });
    // GitHub refuses the App's JWT, as it does for a deleted App.
    f.rejectApp(401);
    const response = yield* f.request("/api/setup");
    assert.equal(response.status, 200);
    const rejected = yield* f.setup.status;
    assert.deepEqual(rejected, {
      _tag: "NeedsInstallation",
      problems: [
        entry(
          AppCredentialsRejected.make({
            appId: AppId.make(123),
            status: 401,
            reason: "Integration not found",
          }),
        ),
      ],
    });
  }).pipe(run, Effect.runPromise));

it("keeps failed exchange recoverable, rejects unsafe requests, and restores legacy credentials", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    assert.equal((yield* f.request("/api/setup/manifest", { name: "usine" }, {})).status, 401);
    const crossSite = yield* f.request(
      "/api/setup/manifest",
      { name: "usine" },
      {
        authorization: `Bearer ${localSecret}`,
        origin: "https://evil.example",
      },
    );
    assert.equal(crossSite.status, 403);
    assert.isNull(crossSite.headers.get("access-control-allow-origin"));
    const currentStatus = yield* f.setup.status;
    assert.deepEqual(currentStatus, {
      _tag: "NoApp",
      owners: [],
      repositories: [],
      personal: signedOutOption,
      replaced: false,
    });
    const currentLink = yield* f.auth.authentication.link;
    const session = yield* f.auth.authentication.consumeLink(
      new URLSearchParams(new URL(currentLink).hash.slice(1)).get("link") ?? "",
      Option.none(),
    );
    assert.equal(
      (yield* f.request(
        "/api/setup/manifest",
        { name: "usine" },
        { cookie: `usine_session=${Redacted.value(session.secret)}` },
      )).status,
      403,
    );
    const begun = yield* f.begin;
    f.failExchange();
    const response = yield* f.request(
      `/api/setup/callback?state=${begun.state}&code=unavailable`,
      undefined,
      { cookie: begun.cookie },
    );
    assert.match(response.headers.get("location") ?? "", /GitHub%20could%20not/);
    const currentExists = yield* f.fs.exists(`${f.directory}/${GITHUB_APP_SECRETS_PATH}`);
    assert.equal(currentExists, false);
    assert.equal((yield* (yield* f.resume).status)._tag, "MissingKey");
    const json3 = jsonKey({
      app_id: 123,
      private_key: pem,
    });
    const restored = yield* f.request("/api/setup/restore", {
      credentials: json3,
    });
    assert.equal(restored.status, 200);
    const saved = yield* loadLocalSecrets(f.directory);
    assert.ok(Option.isSome(saved));
    if (Option.isSome(saved)) assert.equal(Option.isNone(saved.value.clientId), true);
    assert.equal((yield* f.setup.status)._tag, "NeedsInstallation");
  }).pipe(run, Effect.runPromise));

it("drains the activation response before closing setup HTTP and preserves its authentication session", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const currentLink = yield* f.auth.authentication.link;
    const token = new URLSearchParams(new URL(currentLink).hash.slice(1)).get("link") ?? "";
    const session = yield* f.auth.authentication.consumeLink(token, Option.none());
    const ready = yield* Deferred.make<HttpClient.HttpClient>();
    const json4 = jsonKey({
      app_id: 123,
      private_key: pem,
    });
    yield* f.setup.restore(json4);
    const server = HttpRouter.serve(f.transportRoutes).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
    );
    const serving = Effect.gen(function* () {
      const httpClient = yield* HttpClient.HttpClient;
      yield* Deferred.succeed(ready, httpClient);
      return yield* Effect.never;
    }).pipe(Effect.provide(server), Effect.raceFirst(f.setup.changed));
    const running = yield* serving.pipe(Effect.forkScoped);
    const client = yield* Deferred.await(ready);
    const response = yield* client.execute(
      HttpClientRequest.post("/api/setup/activate").pipe(
        HttpClientRequest.bearerToken(session.secret),
      ),
    );
    assert.equal(response.status, 200);
    const currentJson = yield* response.json;
    assert.deepEqual(currentJson, { ok: true });
    yield* Fiber.join(running);
    const access = yield* f.auth.authentication.authenticate(Redacted.value(session.secret));
    assert.equal(access.credential, "bootstrap");
    assert.equal((yield* (yield* f.resume).status)._tag, "NeedsInstallation");
  }).pipe(run, Effect.runPromise));

/** Opens a setup session with the one-time link, as the browser does before any member exists. */
const setupSession = (f: Effect.Success<typeof fixture>) =>
  Effect.gen(function* () {
    const link = yield* f.auth.authentication.link;
    return yield* f.auth.authentication.consumeLink(
      new URLSearchParams(new URL(link).hash.slice(1)).get("link") ?? "",
      Option.none(),
    );
  });

/** The headers of a browser request with the session `issued`. */
const browser = (issued: {
  readonly secret: Redacted.Redacted<string>;
  readonly csrf: string;
}) => ({
  cookie: `usine_session=${Redacted.value(issued.secret)}`,
  "x-usine-csrf": issued.csrf,
  origin: "https://usine.example.test",
});

/** Reads the JSON body of `response`. */
const bodyOf = (response: Response) => Effect.promise((): Promise<Schema.Json> => response.json());

const SetCookie = /^usine_session=(?<secret>[^;]+);.*HttpOnly.*Secure/u;

/** The setup session of the one-time link, in the browser that opened it. */
const setupBrowser: SetupCaller = {
  credential: Option.some("bootstrap"),
  member: Option.none(),
  bearer: false,
};

/** The personal option of alice, whose gh token has the `workflow` scope or lacks it. */
const aliceReady = (workflows: "granted" | "withheld") =>
  ({
    _tag: "PersonalReady",
    login: OperatorLogin.make("alice"),
    source: "gh",
    workflows,
  }) as const;

it("offers the gh login of the operator next to a new App, unless a worker isn't local", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.signInToGh("gist, read:org, repo");
    const offered = yield* f.setup.status;
    assert.deepEqual(offered, {
      _tag: "NoApp",
      owners: [],
      repositories: [],
      personal: aliceReady("withheld"),
      replaced: false,
    });
    const build = WorkerName.make("build");
    f.configure({ workers: [local, { name: build, kind: "ssh" }] });
    const before = f.requests.length;
    const notLocal = yield* f.setup.status;
    assert.deepEqual(notLocal, {
      _tag: "NoApp",
      owners: [],
      repositories: [],
      personal: { _tag: "PersonalNotLocal", worker: build, kind: "ssh" },
      replaced: false,
    });
    // A worker rules the option out before usine reads the token.
    assert.equal(f.requests.length, before);
    const refused = yield* f.request("/api/setup/identity", { identity: "personal" });
    assert.equal(refused.status, 409);
    const body = yield* bodyOf(refused);
    assert.deepEqual(body, {
      code: "setup.personal_identity_refused",
      data: { reason: "remote_worker", worker: "build", kind: "ssh" },
      message:
        "github.identity: personal requires every worker to be local, because attempts get your own GitHub token. Worker build is ssh.",
    });
    assert.deepEqual(f.saved, []);
  }).pipe(run, Effect.runPromise));

it("lists the registry repositories that the account can't use, and saves nothing", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.signInToGh();
    f.register("acme/app", "acme/site", "acme/gone");
    f.grant("acme/app");
    f.grant("acme/site", "read");
    const session = yield* setupSession(f);
    const response = yield* f.request(
      "/api/setup/identity",
      { identity: "personal" },
      browser(session),
    );
    assert.equal(response.status, 200);
    const body = yield* bodyOf(response);
    assert.deepEqual(body, {
      _tag: "AccessRefused",
      repositories: [
        {
          repository: "acme/site",
          message:
            "alice can read acme/site but can't push to it. usine needs write access to push branches and change labels.",
        },
        {
          repository: "acme/gone",
          message:
            "alice can't read acme/gone: GitHub returned 404. Check the name, and that alice has access to it. If acme uses SAML single sign-on, sign in to acme on github.com, then run gh auth login again.",
        },
      ],
    });
    assert.isNull(response.headers.get("set-cookie"));
    assert.deepEqual(f.saved, []);
    const members = yield* f.auth.store.members;
    assert.deepEqual(members, []);
    const sole = yield* f.auth.authentication.soleMember;
    assert.isTrue(Option.isNone(sole));
    // The setup session still works, and setup still offers the choice.
    const access = yield* f.auth.authentication.authenticate(Redacted.value(session.secret));
    assert.equal(access.credential, "bootstrap");
    assert.equal((yield* f.setup.status)._tag, "NoApp");
  }).pipe(run, Effect.runPromise));

it("saves a personal identity, signs its account in, and ends the setup sessions", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.signInToGh();
    f.register("acme/app");
    f.grant("acme/app");
    const session = yield* setupSession(f);
    const response = yield* f.request(
      "/api/setup/identity",
      { identity: "personal" },
      browser(session),
    );
    assert.equal(response.status, 200);
    const body = yield* bodyOf(response);
    assert.deepEqual(body, { _tag: "Saved" });
    assert.deepEqual(f.saved, [
      {
        value: { version: 2, github: { identity: "personal" } },
        actor: Option.some(alice.login),
        admin: true,
      },
    ]);
    const members = yield* f.auth.store.members;
    assert.deepEqual(
      members.map(({ login, personalIdentity }) => ({ login, personalIdentity })),
      [{ login: alice.login, personalIdentity: true }],
    );
    const sole = yield* f.auth.authentication.soleMember;
    assert.equal(Option.getOrUndefined(sole)?.login, alice.login);
    // The response signs the browser in as alice; the setup session ends.
    const cookie = response.headers
      .getSetCookie()
      .map((header) => SetCookie.exec(header)?.groups?.["secret"])
      .find((secret) => secret !== undefined);
    assert.ok(cookie);
    const signedIn = yield* f.auth.authentication.authenticate(cookie);
    assert.equal(signedIn.credential, "member");
    assert.equal(Option.getOrUndefined(signedIn.member)?.login, alice.login);
    const ended = yield* f.auth.authentication
      .authenticate(Redacted.value(session.secret))
      .pipe(Effect.flip);
    assert.equal(ended.code, "auth.unauthenticated");
    const status = yield* f.setup.status;
    assert.deepEqual(status, { _tag: "Ready", problems: [] });
  }).pipe(run, Effect.runPromise));

it("serves the personal card while usine can't use the token, then the account to sign in", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.configure({ github: { identity: "personal" } });
    f.register("acme/app");
    f.grant("acme/app");
    const unavailable = yield* f.setup.status;
    assert.deepEqual(unavailable, signedOutOption);
    const activation = yield* f.request("/api/setup/activate", {});
    assert.equal(activation.status, 409);
    const refusal = yield* bodyOf(activation);
    assert.deepInclude(refusal, {
      code: "setup.personal_identity_unavailable",
      data: { detail: signedOut.message },
    });
    // The operator runs gh auth login, then checks again.
    f.signInToGh();
    const ready = yield* f.setup.status;
    assert.deepEqual(ready, aliceReady("granted"));
    const choice = yield* f.setup.chooseIdentity("personal", setupBrowser);
    assert.deepEqual(choice.outcome, { _tag: "Saved" });
    assert.isTrue(Option.isSome(choice.session));
    // usine.yaml already chose the personal identity.
    assert.deepEqual(f.saved, []);
    const signedIn = yield* f.setup.status;
    assert.deepEqual(signedIn, { _tag: "Ready", problems: [] });
    yield* f.setup.activate;
    yield* f.setup.changed;
  }).pipe(run, Effect.runPromise));

it("switches back to a GitHub App, and lets every member sign in again", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.signInToGh();
    yield* f.setup.chooseIdentity("personal", setupBrowser);
    const personal = yield* f.setup.status;
    assert.deepEqual(personal, {
      _tag: "Repositories",
      signIn: false,
      github: false,
      problems: [],
    });
    const response = yield* f.request("/api/setup/identity", { identity: "app" });
    assert.equal(response.status, 200);
    const body = yield* bodyOf(response);
    assert.deepEqual(body, { _tag: "Saved" });
    assert.deepEqual(
      f.saved.map(({ value, actor }) => ({ value, actor })),
      [
        {
          value: { version: 2, github: { identity: "personal" } },
          actor: Option.some(alice.login),
        },
        { value: { version: 2, github: { identity: "app" } }, actor: Option.some(localActor) },
      ],
    );
    const sole = yield* f.auth.authentication.soleMember;
    assert.isTrue(Option.isNone(sole));
    assert.equal((yield* f.setup.status)._tag, "NoApp");
  }).pipe(run, Effect.runPromise));

it("refuses to change how usine acts on GitHub while the runtime runs", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.signInToGh();
    const runtime = yield* f.runtime;
    const error = yield* runtime.chooseIdentity("personal", setupBrowser).pipe(Effect.flip);
    assert.equal(error.code, "setup.runtime_running");
    assert.match(error.message, /usine restart/u);
    assert.deepEqual(f.saved, []);
  }).pipe(run, Effect.runPromise));

const onlyAlice =
  "Only alice can choose to act on GitHub as alice. In the instance folder, set github.identity with usine config edit settings instance, then run usine restart.";

it("refuses another member's session the personal identity of alice, and saves nothing", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.signInToGh();
    // bob, an instance admin, opens setup while the App credentials are missing.
    yield* f.auth.store.add(bob, false);
    const session = yield* setupSession(f);
    const response = yield* f.request(
      "/api/setup/identity",
      { identity: "personal" },
      browser(session),
    );
    assert.equal(response.status, 403);
    const body = yield* bodyOf(response);
    assert.deepEqual(body, {
      code: "setup.personal_identity_caller",
      data: { login: "alice" },
      message: onlyAlice,
    });
    assert.isNull(response.headers.get("set-cookie"));
    assert.deepEqual(f.saved, []);
    const sole = yield* f.auth.authentication.soleMember;
    assert.isTrue(Option.isNone(sole));
    const members = yield* f.auth.store.members;
    assert.deepEqual(
      members.map(({ login }) => login),
      [bob.login],
    );
    // bob's session still signs in as bob.
    const access = yield* f.auth.authentication.authenticate(Redacted.value(session.secret));
    assert.equal(Option.getOrUndefined(access.member)?.login, bob.login);
  }).pipe(run, Effect.runPromise));

it("refuses a setup session sent as a bearer token, which would get a session cookie", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.signInToGh();
    const session = yield* setupSession(f);
    const response = yield* f.request(
      "/api/setup/identity",
      { identity: "personal" },
      { authorization: `Bearer ${Redacted.value(session.secret)}` },
    );
    assert.equal(response.status, 403);
    assert.isNull(response.headers.get("set-cookie"));
    assert.deepEqual(f.saved, []);
    const members = yield* f.auth.store.members;
    assert.deepEqual(members, []);
  }).pipe(run, Effect.runPromise));

it("saves the personal identity for the local admin token and for its own account, without a new session", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.signInToGh();
    const local = yield* f.request("/api/setup/identity", { identity: "personal" });
    assert.equal(local.status, 200);
    const saved = yield* bodyOf(local);
    assert.deepEqual(saved, { _tag: "Saved" });
    assert.isNull(local.headers.get("set-cookie"));
    assert.equal(f.saved.length, 1);
    const link = yield* f.auth.authentication.link;
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get("link");
    const consumed = yield* f.request("/api/auth/link/consume", { token, as: "token" }, {});
    assert.isNull(consumed.headers.get("set-cookie"));
    const consumedBody = yield* bodyOf(consumed);
    const credential = yield* Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.String }))(
      consumedBody,
    );
    const signed = yield* f.auth.authentication.authenticate(credential.token);
    assert.equal(Option.getOrUndefined(signed.member)?.login, alice.login);
    assert.equal(Option.getOrUndefined(signed.token)?.kind, "device");
    // alice, now a member, opens setup again and continues as herself.
    const session = yield* setupSession(f);
    const own = yield* f.request("/api/setup/identity", { identity: "personal" }, browser(session));
    assert.equal(own.status, 200);
    assert.isNull(own.headers.get("set-cookie"));
    const access = yield* f.auth.authentication.authenticate(Redacted.value(session.secret));
    assert.equal(Option.getOrUndefined(access.member)?.login, alice.login);
  }).pipe(run, Effect.runPromise));

/** The backups that replacing the App left in `.usine`. */
const backups = (f: Effect.Success<typeof fixture>) =>
  Effect.map(f.fs.readDirectory(`${f.directory}/.usine`), (names) =>
    names.filter((name) => name.startsWith("github-app.replaced-")),
  );

it("sets the App aside in setup mode, so setup offers a new App under the registry owner", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.register("acme/app");
    // App creation started, and the App that it created belongs to alice.
    yield* f.begin;
    yield* f.setup.restore(jsonKey({ app_id: 123, private_key: pem }));
    f.install("alice", "alice/sandbox");
    assert.equal((yield* f.setup.status)._tag, "NeedsInstallation");
    const response = yield* f.request("/api/setup/replace-app", {});
    assert.equal(response.status, 200);
    const body = yield* bodyOf(response);
    assert.deepEqual(body, { ok: true });
    const status = yield* f.setup.status;
    assert.deepEqual(status, {
      _tag: "NoApp",
      owners: [acme],
      repositories: [RepositoryName.make("acme/app")],
      personal: signedOutOption,
      replaced: true,
    });
    const [backup, ...others] = yield* backups(f);
    assert.match(backup ?? "", /^github-app\.replaced-\d{8}T\d{6}Z\.json$/u);
    assert.deepEqual(others, []);
    const saved = yield* f.fs.stat(`${f.directory}/.usine/${backup}`);
    assert.equal(saved.mode & 0o777, 0o600);
    const credentials = yield* f.fs.exists(`${f.directory}/${GITHUB_APP_SECRETS_PATH}`);
    assert.isFalse(credentials);
    const marker = yield* f.fs.exists(`${f.directory}/.usine/github-app-setup`);
    assert.isFalse(marker);
    // A second request finds nothing to set aside, and changes nothing.
    yield* f.setup.replaceApp;
    const after = yield* backups(f);
    assert.deepEqual(after, [backup]);
  }).pipe(run, Effect.runPromise));

it("refuses to set the App aside while the runtime uses it or the environment sets it", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.setup.restore(jsonKey({ app_id: 123, private_key: pem }));
    const runtime = yield* f.runtime;
    const running = yield* runtime.replaceApp.pipe(Effect.flip);
    assert.equal(running.code, "setup.runtime_running");
    assert.equal(
      running.message,
      "usine is running with this App. Stop usine, run usine replace-github-app in the instance folder, then run usine up.",
    );
    const environment = (variables: Record<string, string>) =>
      f.setup.replaceApp.pipe(
        Effect.flip,
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(variables))),
      );
    const both = yield* environment({ USINE_GITHUB_APP_ID: "123", USINE_GITHUB_PRIVATE_KEY: pem });
    assert.equal(both.code, "setup.app_in_environment");
    assert.equal(
      plainText(both.message),
      "USINE_GITHUB_APP_ID and USINE_GITHUB_PRIVATE_KEY set this instance's App. Unset them to create another App.",
    );
    const key = yield* environment({ USINE_GITHUB_PRIVATE_KEY: pem });
    assert.equal(
      plainText(key.message),
      "USINE_GITHUB_PRIVATE_KEY sets this instance's App. Unset it to create another App.",
    );
    const kept = yield* backups(f);
    assert.deepEqual(kept, []);
    const credentials = yield* f.fs.exists(`${f.directory}/${GITHUB_APP_SECRETS_PATH}`);
    assert.isTrue(credentials);
  }).pipe(run, Effect.runPromise));

it(
  "submits the cookie-free setup manifest to GitHub in a browser",
  () =>
    Effect.gen(function* () {
      const page = yield* browserPage;
      const f = yield* fixture.pipe(Effect.provide(emptyEnvironment));
      const begun = yield* f.request("/api/setup/manifest", {
        name: "usine",
        returnTo: "usine-desktop://setup",
      });
      const prepared = yield* bodyOf(begun);
      const { start, action, manifest } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ start: Schema.String, action: Schema.String, manifest: Schema.String }),
      )(prepared);
      const url = new URL(start);
      const form = yield* f.request(url.pathname + url.search, undefined, {});
      assert.equal(form.status, 200);
      const checkPage = yield* authPageChecks(page);
      yield* checkPage(form.clone(), "Create the GitHub App", ["Continue to GitHub"]);
      const body = yield* Effect.promise(() => form.text());
      yield* Effect.promise(() =>
        page.route(start, (route) =>
          route.fulfill({ body, headers: Object.fromEntries(form.headers) }),
        ),
      );
      yield* Effect.promise(() =>
        page.route("https://github.com/**", (route) => route.fulfill({ body: "Done" })),
      );
      yield* Effect.promise(() => page.goto(start));
      const [submission] = yield* Effect.promise(() =>
        Promise.all([
          page.waitForRequest(action),
          page.getByRole("button", { name: "Continue to GitHub" }).click(),
        ]),
      );
      assert.equal(submission.method(), "POST");
      assert.isUndefined(submission.headers().referer);
      assert.equal(new URLSearchParams(submission.postData() ?? "").get("manifest"), manifest);
      const callback = yield* f.request(
        "/api/setup/callback" + url.search + "&code=ok",
        undefined,
        {},
      );
      yield* checkPage(callback, "GitHub App was created", ["usine"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise),
  45000,
);

it.each([true, false])(
  "returns GitHub App creation to the client without cookies (success %s)",
  (success) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const returnTo = "usine-desktop://setup";
      const invalid = yield* f.request("/api/setup/manifest", {
        name: "usine",
        returnTo: "https://evil.example/",
      });
      assert.equal(invalid.status, 400);
      const other = "http://127.0.0.1:8123/setup";
      const neighbor = yield* f.request("/api/setup/manifest", { name: "other", returnTo: other });
      const otherBody = yield* bodyOf(neighbor);
      const first = yield* Schema.decodeUnknownEffect(Schema.Struct({ start: Schema.String }))(
        otherBody,
      );
      const begun = yield* f.request("/api/setup/manifest", { name: "usine", returnTo });
      assert.isNull(begun.headers.get("set-cookie"));
      const body = yield* bodyOf(begun);
      const { start, action } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ start: Schema.String, action: Schema.String }),
      )(body);
      const url = new URL(start);
      const form = yield* f.request(url.pathname + url.search, undefined, {});
      const html = yield* Effect.promise(() => form.text());
      assert.include(html, action);
      assert.include(html, 'name="manifest"');
      assert.include(
        form.headers.get("content-security-policy") ?? "",
        "form-action https://github.com",
      );
      if (!success) f.failExchange();
      const callback = yield* f.request(
        "/api/setup/callback" + url.search + "&code=ok",
        undefined,
        {},
      );
      assert.equal(callback.status, 200);
      assert.isNull(callback.headers.get("set-cookie"));
      const result = yield* Effect.promise(() => callback.text());
      assert.include(
        result,
        returnTo + (success ? "?result=created" : "?result=failed&amp;error="),
      );
      const saved = yield* f.fs.exists(f.directory + "/" + GITHUB_APP_SECRETS_PATH);
      assert.equal(saved, success);
      const otherCallback = yield* f.request(
        "/api/setup/callback" + new URL(first.start).search + "&code=other",
        undefined,
        {},
      );
      const otherResult = yield* Effect.promise(() => otherCallback.text());
      assert.include(otherResult, other + "?result=failed");
      const expired = yield* f.request(url.pathname + url.search);
      assert.equal(expired.status, 404);
    }).pipe(run, Effect.runPromise),
);

it("expires an unused app setup state after ten minutes", () =>
  Effect.gen(function* () {
    const { setup } = yield* fixture;
    const { state } = yield* setup.begin({
      name: "usine",
      organization: Option.none(),
      returnTo: "usine-desktop://setup",
    });
    const prepared = yield* setup.prepared(state);
    assert.isTrue(Option.isSome(prepared));
    yield* TestClock.adjust("11 minutes");
    const expired = yield* setup.prepared(state);
    assert.isTrue(Option.isNone(expired));
  }).pipe(run, Effect.provide(TestClock.layer()), Effect.runPromise));
