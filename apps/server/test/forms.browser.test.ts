// @module-tag timing
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { AppRequestId, AuthApi } from "@usine/api/auth";
import { DESKTOP_APP_SETUP_RETURN } from "@usine/api/desktop";
import { SetupApi } from "@usine/api/setup";
import { InstanceDirectory } from "@usine/core/instance";
import { GitHubIdentity } from "@usine/github/identity";
import { ConfigurationEditor } from "@usine/orchestrator/operator";
import {
  ConfigProvider,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  type Scope,
} from "effect";
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { authorizePath } from "../src/auth/app.ts";
import { verifierChallenge } from "../src/auth/crypto.ts";
import { authenticatedRoutes } from "../src/auth/http.ts";
import type { FormPage } from "../src/auth/page.ts";
import { securityMiddleware } from "../src/security.ts";
import { Setup } from "../src/setup/control.ts";
import { alice, authFixture, localSecret } from "./auth/fixture.ts";
import { linkToken } from "./auth/requests.ts";
import { browserPage, submitForm } from "./support/browser.ts";

const routes = AuthApi.endpoints;
const server = Effect.gen(function* () {
  const context = yield* Layer.build(NodeHttpServer.layerTest);
  const address = Context.get(context, HttpServer.HttpServer).address;
  assert(address._tag !== "UnixPathAddress");
  const origin = `http://127.0.0.1:${address.port}`;
  const services = yield* authFixture([alice], alice, undefined, undefined, [], origin);
  const app = Layer.mergeAll(
    authenticatedRoutes(services).routes,
    securityMiddleware(services.authentication),
    HttpRouter.add("GET", "/return", HttpServerResponse.text("Returned to test app")),
  );
  const serve = (setup?: Setup["Service"]) =>
    app.pipe(
      HttpRouter.provideRequest(setup === undefined ? Layer.empty : Layer.succeed(Setup, setup)),
      HttpRouter.serve,
      Layer.provide(Layer.succeedContext(context)),
      Layer.build,
    );
  return { origin, services, serve };
});

const verifier = "v".repeat(43);
const authorization = Effect.gen(function* () {
  const { origin, services, serve } = yield* server;
  yield* serve();
  const page = yield* browserPage;
  const returnTo = origin + "/return";
  const created = yield* Effect.promise(() =>
    page.request.post(origin + routes.appRequest.path, {
      data: { name: "test app", challenge: verifierChallenge(verifier), returnTo },
    }),
  );
  const result = yield* Effect.promise(() => created.json());
  const { request } = yield* Schema.decodeUnknownEffect(Schema.Struct({ request: AppRequestId }))(
    result,
  );
  const link = yield* services.authentication.link;
  return { page, origin, returnTo, request, url: origin + authorizePath(request), link };
});

type FormProof = Effect.Effect<void, Error, NodeServices.NodeServices | Scope.Scope>;

const formProofs = {
  "sign-in": Effect.gen(function* () {
    const { page, origin, url, link } = yield* authorization;
    yield* Effect.promise(() => page.goto(url));
    yield* Effect.promise(() => page.getByRole("textbox").fill(link));
    yield* submitForm(page, "Sign in", origin + routes.authorizeSignIn.path, 303);
    assert.equal(page.url(), url);
    const heading = yield* Effect.promise(() => page.getByRole("heading").innerText());
    assert.equal(heading, "Authorize this app?");
    const session = yield* Effect.promise(() => page.request.get(origin + routes.session.path));
    const body = yield* Effect.promise(() => session.json());
    const { member } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ member: Schema.Struct({ login: Schema.String }) }),
    )(body);
    assert.equal(member.login, alice.login);
  }),
  approval: Effect.gen(function* () {
    const { page, origin, url, link, returnTo, request } = yield* authorization;
    const signed = yield* Effect.promise(() =>
      page.request.post(origin + routes.consumeLink.path, { data: { token: linkToken(link) } }),
    );
    assert.equal(signed.status(), 200);
    yield* Effect.promise(() => page.goto(url));
    yield* submitForm(page, "Approve", origin + routes.decide.path, 200);
    yield* Effect.promise(() => page.waitForURL(returnTo + "**"));
    const body = yield* Effect.promise(() => page.locator("body").innerText());
    assert.equal(body, "Returned to test app");
    const params = new URL(page.url()).searchParams;
    assert.equal(params.get("request"), request);
    const exchanged = yield* Effect.promise(() =>
      page.request.post(origin + routes.appToken.path, {
        data: { code: params.get("code"), verifier },
      }),
    );
    assert.equal(exchanged.status(), 200);
    const issued = yield* Effect.promise(() => exchanged.json());
    yield* Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.NonEmptyString }))(issued);
  }),
  "github-app-manifest": Effect.gen(function* () {
    const { origin, services, serve } = yield* server;
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const context = yield* Setup.layer(
      InstanceDirectory.make(directory),
      Effect.succeed({ repos: [], workers: [], github: { identity: "app" } }),
      services,
      "setup",
      Layer.mock(GitHubIdentity)({ kind: "personal" }),
    ).pipe(
      Layer.provide(Layer.mock(ConfigurationEditor)({})),
      Layer.provide(FetchHttpClient.layer),
      Layer.build,
    );
    const setup = Context.get(context, Setup);
    yield* serve(setup).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))));
    const page = yield* browserPage;
    const begun = yield* Effect.promise(() =>
      page.request.post(origin + SetupApi.endpoints.manifest.path, {
        headers: { authorization: `Bearer ${localSecret}` },
        data: { name: "usine", returnTo: DESKTOP_APP_SETUP_RETURN },
      }),
    );
    assert.equal(begun.status(), 200);
    const prepared = yield* Effect.promise(() => begun.json());
    const { start, action, manifest } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        start: Schema.String,
        action: Schema.String,
        manifest: Schema.NonEmptyString,
      }),
    )(prepared);
    yield* Effect.promise(() =>
      page.route("https://github.com/**", (route) => route.fulfill({ body: "Done" })),
    );
    yield* Effect.promise(() => page.goto(start));
    const response = yield* submitForm(page, "Continue to GitHub", action, 200);
    assert.equal(page.url(), action);
    const submission = response.request();
    assert.isUndefined(submission.headers().referer);
    assert.equal(new URLSearchParams(submission.postData() ?? "").get("manifest"), manifest);
    const state = new URL(action).searchParams.get("state");
    assert.ok(state);
    const pending = yield* setup.prepared(state);
    assert.isTrue(Option.exists(pending, (entry) => entry.manifest === manifest));
  }),
} satisfies Record<FormPage, FormProof>;

for (const [name, proof] of Object.entries<FormProof>(formProofs)) {
  it.live(
    `submits the ${name} form in Chromium`,
    () => proof.pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    45000,
  );
}
