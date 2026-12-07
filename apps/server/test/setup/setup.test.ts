import { jsonKey } from "@usine/core/json-key";
// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { generateKeyPairSync } from "node:crypto";
import { NodeServices, NodeHttpServer } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { RepositoryName } from "@usine/core/repository";
import { GitHubAccount } from "@usine/github/account";
import {
  AppCredentialsRejected,
  AppIdentity,
  AppNotInstalled,
  AppOwnedByOtherAccount,
  AppRepositoryNotSelected,
} from "@usine/github/diagnosis";
import {
  APP_REPOSITORY_PERMISSIONS,
  AppId,
  AppSlug,
  REQUIRED_REPOSITORY_PERMISSIONS,
} from "@usine/github/github-app";
import { GITHUB_APP_SECRETS_PATH, loadLocalSecrets } from "@usine/github/local-secrets";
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
  Schema,
  DateTime,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter } from "effect/http";
import { assert, it } from "vitest";
import { GitHubSignIn, githubSignInLayer } from "../../src/auth/github.ts";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { Setup } from "../../src/setup/control.ts";
import { securityMiddleware } from "../../src/security.ts";
import { setupRoutes } from "../../src/setup/http.ts";
import { alice, authFixture, localSecret } from "../auth/fixture.ts";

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

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const currentDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-setup-" });
  const directory = InstanceDirectory.make(currentDirectory);
  const auth = yield* authFixture([]);
  let installation: FakeInstallation | undefined;
  let appOwner = "alice";
  let appStatus = 200;
  let registry: ReadonlyArray<RepositoryName> = [];
  let exchangeStatus = 201;
  const requests: string[] = [];
  /** Answers `method` on the path of `url` as GitHub would. */
  const route = (method: string, url: URL): Response => {
    const path = url.pathname;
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
      HttpClientResponse.fromWeb(request, route(request.method, new URL(request.url))),
    );
  });
  const source = loadLocalSecrets(directory).pipe(Effect.provide(NodeServices.layer));
  const githubContext = yield* source.pipe(
    githubSignInLayer,
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.build,
  );
  const github = Context.get(githubContext, GitHubSignIn);
  const setupContext = yield* Layer.build(
    Setup.layer(
      directory,
      Effect.sync(() => registry),
      { ...auth, github },
      "setup",
    ).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
  );
  const setup = Context.get(setupContext, Setup);
  const resume = Layer.build(
    Setup.layer(
      directory,
      Effect.sync(() => registry),
      { ...auth, github },
      "setup",
    ).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
  ).pipe(Effect.map((context) => Context.get(context, Setup)));
  const routes = setupRoutes(setup, auth.authentication.origin);
  const secured = authenticatedRoutes(auth);
  const transportRoutes = Layer.mergeAll(
    securityMiddleware(auth.authentication),
    routes.callback,
    routes.protected.pipe(Layer.provide(secured.guard.layer)),
  );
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
      return app.handler(new Request(`https://usine.example${path}`, options));
    });
  const begin = Effect.gen(function* () {
    const response = yield* request(
      "/api/setup/manifest",
      { name: "usine test" },
      {
        authorization: `Bearer ${localSecret}`,
        origin: "https://usine.example",
      },
    );
    assert.equal(response.status, 200);
    const responseBody = yield* Effect.promise(() => response.json());
    const result = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ action: Schema.String, manifest: Schema.String }),
    )(responseBody);
    const state = new URL(result.action).searchParams.get("state");
    assert.ok(state);
    return { ...result, state, cookie: `usine_app_state=${state}` };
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
      registry = names.map((name) => RepositoryName.make(name));
    },
    failExchange: () => {
      exchangeStatus = 503;
    },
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
    assert.deepEqual(currentStatus, { _tag: "NoApp", owners: [], repositories: [] });
    assert.equal((yield* f.request("/api/setup/activate", {})).status, 409);
    const currentAvailable = yield* f.github.available;
    assert.equal(currentAvailable, false);
    const begun = yield* f.begin;
    const json1 = yield* Schema.decodeEffect(
      Schema.fromJsonString(
        Schema.Struct({
          default_permissions: Schema.Record(Schema.String, Schema.String),
          callback_urls: Schema.Array(Schema.String),
          hook_attributes: Schema.Struct({ url: Schema.String }),
        }),
      ),
    )(begun.manifest).pipe(Effect.orDie);
    const manifest = json1;
    assert.deepEqual(manifest.default_permissions, {
      ...REQUIRED_REPOSITORY_PERMISSIONS,
      checks: "write",
      workflows: "write",
    });
    assert.deepEqual(manifest.callback_urls, ["https://usine.example/api/auth/callback"]);
    assert.equal(manifest.hook_attributes.url, "https://usine.example/webhooks/github");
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
    assert.equal(response.headers.get("location"), "/setup");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.include(response.headers.get("content-security-policy") ?? "", "script-src 'self'");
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
      "https://usine.example/api/auth/callback",
    );
    assert.match(authorizationUrl, /client_id=Iv1.created/);
    const decodedValue4 = yield* f.github.web(
      "user-code",
      "https://usine.example/api/auth/callback",
    );
    assert.equal(decodedValue4.login, alice.login);
    const replay = yield* f.request(callback, undefined, { cookie: begun.cookie });
    assert.match(replay.headers.get("location") ?? "", /already%20completed/);
    assert.equal(f.requests.filter((url) => url.includes("/conversions")).length, 1);
    const installation = yield* (yield* f.resume).status;
    assert.deepEqual(installation, {
      _tag: "NeedsInstallation",
      problems: [AppNotInstalled.make({ app, account: aliceAccount, repositories: [] })],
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
        AppOwnedByOtherAccount.make({
          app,
          account: acme,
          repositories: [RepositoryName.make("acme/app")],
        }),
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
      problems: [notSelected],
    });
    yield* f.auth.store.add(alice, true);
    const ready = yield* f.setup.status;
    assert.deepEqual(ready, { _tag: "Ready", problems: [notSelected] });
    // GitHub refuses the App's JWT, as it does for a deleted App.
    f.rejectApp(401);
    const response = yield* f.request("/api/setup");
    assert.equal(response.status, 200);
    const rejected = yield* f.setup.status;
    assert.deepEqual(rejected, {
      _tag: "NeedsInstallation",
      problems: [
        AppCredentialsRejected.make({
          appId: AppId.make(123),
          status: 401,
          reason: "Integration not found",
        }),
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
    assert.deepEqual(currentStatus, { _tag: "NoApp", owners: [], repositories: [] });
    const currentLink = yield* f.auth.authentication.link;
    const session = yield* f.auth.authentication.consumeLink(
      new URLSearchParams(new URL(currentLink).hash.slice(1)).get("link") ?? "",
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
    const session = yield* f.auth.authentication.consumeLink(token);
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
