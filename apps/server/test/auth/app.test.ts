// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { assert, it } from "@effect/vitest";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { FetchHttpClient, HttpRouter, HttpServerRequest } from "effect/http";
import { DESKTOP_APP_RETURN, DESKTOP_APP_ORIGIN } from "@usine/api/desktop";
import { signIn as cliSignIn } from "../../src/auth/cli.ts";
import { SignInCommand } from "../../src/cli.ts";
import { ServerOrigin } from "../../src/deployment.ts";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { verifierChallenge } from "../../src/auth/crypto.ts";
import { GitHubUser, type Member } from "../../src/auth/model.ts";
import { securityMiddleware } from "../../src/security.ts";
import { authPageChecks } from "../support/auth-page.ts";
import { browserPage } from "../support/browser.ts";
import { alice, bob, authFixture, localSecret } from "./fixture.ts";
import { cookie, linkToken } from "./requests.ts";

const origin = "https://usine.example";
const verifier = "v".repeat(43);
const fixture = Effect.fn("App.fixture")(function* (
  members: ReadonlyArray<Member> = [alice],
  uiUrl = Option.some(origin),
) {
  const services = yield* authFixture(members, alice, undefined, undefined, [], origin, uiUrl);
  const currentClock = yield* Clock.Clock;
  const clock = Context.make(Clock.Clock, currentClock);
  const peer = HttpRouter.middleware(
    (handler) =>
      Effect.updateService(handler, HttpServerRequest.HttpServerRequest, (request) =>
        request.modify({ remoteAddress: Option.some(request.headers["test-peer"] ?? "127.0.0.1") }),
      ),
    { global: true },
  );
  const app = HttpRouter.toWebHandler(
    Layer.mergeAll(
      authenticatedRoutes(services).routes,
      securityMiddleware(services.authentication),
      peer,
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
  const fetch: typeof globalThis.fetch = (input, init) =>
    app.handler(new Request(input, init), clock);
  const send = (
    path: string,
    body?: Schema.Json | URLSearchParams,
    headers: Record<string, string> = {},
    method = body === undefined ? "GET" : "POST",
  ) =>
    Effect.promise(() => {
      const options: RequestInit = {
        method,
        headers:
          body instanceof URLSearchParams
            ? headers
            : { "content-type": "application/json", ...headers },
      };
      if (body !== undefined) options.body = body instanceof URLSearchParams ? body : jsonKey(body);
      return fetch(origin + path, options);
    });
  const start = (returnTo: string, headers: Record<string, string> = {}, proof = verifier) =>
    send(
      "/api/auth/app/requests",
      {
        returnTo,
        name: "<script>alert(1)</script>",
        challenge: verifierChallenge(proof),
        scopes: [{ permission: "read", scope: { _tag: "Instance" } }],
      },
      headers,
    );
  const create = (returnTo: string, headers?: Record<string, string>, proof = verifier) =>
    start(returnTo, headers, proof).pipe(
      Effect.flatMap((response) => Effect.promise(() => response.json())),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ request: Schema.String }))),
      Effect.map(({ request }) => request),
    );
  const signIn = Effect.gen(function* () {
    const link = yield* services.authentication.link;
    const signed = yield* send("/api/auth/link/consume", { token: linkToken(link) });
    const headers = { origin, cookie: cookie(signed) };
    const session = yield* send("/api/auth/session", undefined, headers);
    const { csrf } = yield* read(session, Schema.Struct({ csrf: Schema.String }));
    return { headers, csrf };
  });
  return { services, send, start, create, signIn, fetch };
});

const read = <A, I>(response: Response, schema: Schema.Codec<A, I>) =>
  Effect.promise(() => response.json()).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));
const text = (response: Response) => Effect.promise(() => response.text());
const exchangePath = "/api/auth/app/token";
const authorize = "/api/auth/app/authorize";
it.live(
  "keeps authorization, refusal and callback pages on the web theme and keyboard accessible without a local UI",
  () =>
    Effect.gen(function* () {
      const page = yield* browserPage;
      const checkPage = yield* authPageChecks(page);
      const { services, send, create, signIn } = yield* fixture(
        [alice],
        Option.some("https://ui.usine.example"),
      );
      const request = yield* create(DESKTOP_APP_RETURN);
      const path = authorize + "?request=" + request;
      const unsigned = yield* send(path);
      yield* checkPage(unsigned, "Sign in to authorize", [
        "Sign in with GitHub",
        "link",
        "Sign in",
      ]);
      const { headers, csrf } = yield* signIn;
      const confirmation = yield* send(path, undefined, headers);
      yield* checkPage(confirmation, "Authorize this app?", ["Approve", "Deny"]);
      const details = yield* Effect.promise(() => page.locator("dd").allTextContents());
      assert.deepEqual(details, [
        "<script>alert(1)</script>",
        "alice",
        origin,
        "the usine desktop app on this computer",
        "read (Instance)",
        "When you revoke the token",
      ]);
      for (const decision of ["approve", "deny"]) {
        const id = yield* create(DESKTOP_APP_RETURN);
        const answer = yield* send(
          authorize,
          new URLSearchParams({ request: id, csrf, decision }),
          headers,
        );
        yield* checkPage(answer, decision === "deny" ? "denied" : "approved", [
          "<script>alert(1)</script>",
        ]);
      }
      const setup = yield* send(path, undefined, { authorization: "Bearer " + localSecret });
      yield* checkPage(setup, "Finish setup", []);
      yield* services.authentication.setSoleMember(
        Option.some(GitHubUser.make({ id: bob.id, login: bob.login })),
      );
      const refused = yield* send(path, undefined, headers);
      yield* checkPage(refused, "only bob can sign in", []);
      const expired = yield* send(authorize + "?request=expired");
      assert.equal(expired.status, 404);
      yield* checkPage(expired, "request expired", []);
      const api = yield* fixture([alice], Option.none());
      const start = yield* api.send("/api/auth/github");
      const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
      const callback = yield* api.send(
        "/api/auth/callback?state=" + state + "&code=ok",
        undefined,
        { cookie: cookie(start) },
      );
      yield* checkPage(callback, "serves no web UI", []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  45000,
);

it.live.each([DESKTOP_APP_RETURN, "http://127.0.0.1:8123/return", "http://[::1]:9090/cb"])(
  "signs in, approves and redeems once at %s",
  (returnTo) =>
    Effect.gen(function* () {
      const { services, send, create } = yield* fixture();
      const request = yield* create(returnTo);
      const link = yield* services.authentication.link;
      const form = new URLSearchParams({ request, link });
      const missing = yield* send(authorize + "/sign-in", form);
      assert.equal(missing.status, 403);
      assert.equal((yield* send(authorize + "/sign-in", form, { origin: "null" })).status, 403);
      const signed = yield* send(authorize + "/sign-in", form, { origin });
      assert.equal(signed.status, 303);
      const headers = { origin, cookie: cookie(signed) };
      const confirm = yield* send(authorize + "?request=" + request, undefined, headers);
      const html = yield* text(confirm);
      assert.include(html, "&lt;script&gt;alert(1)&lt;/script&gt;");
      assert.notInclude(confirm.headers.get("content-security-policy") ?? "", "script-src");
      const csrf = /name="csrf" value="([^"]+)"/u.exec(html)?.[1] ?? "";
      assert.isNotEmpty(csrf);
      const consent = new URLSearchParams({ request, decision: "approve", csrf });
      for (const [h, status] of [
        [{ origin }, 401],
        [{ ...headers, origin: "https://client.example" }, 403],
        [{ ...headers, origin: "null" }, 403],
        [{ cookie: headers.cookie }, 403],
      ] as const) {
        const refused = yield* send(authorize, consent, h);
        assert.equal(refused.status, status);
      }
      const wrong = yield* send(
        authorize,
        new URLSearchParams({ request, decision: "approve", csrf: "wrong" }),
        headers,
      );
      assert.equal(wrong.status, 403);
      const approved = yield* send(authorize, consent, headers);
      const answer = yield* text(approved);
      assert.include(answer, returnTo + "?request=" + request);
      const code = /code=([\w-]+)/u.exec(answer)?.[1] ?? "";
      const exchange = send(exchangePath, { code, verifier });
      const response = yield* exchange;
      assert.equal(response.status, 200);
      const replay = yield* exchange;
      assert.equal(replay.status, 401);
      const body = yield* Effect.promise(() => response.json());
      const { token } = yield* Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.String }))(
        body,
      );
      const bearer = { authorization: "Bearer " + token };
      const list = yield* send("/api/tokens", undefined, bearer);
      const json = yield* Effect.promise(() => list.json());
      const tokens = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
      )(json);
      assert.lengthOf(tokens, 1);
      assert.equal(tokens[0]?.kind, "device");
      const write = yield* send("/api/members", { login: "user" }, bearer);
      assert.equal(write.status, 403);
      const refused = yield* send("/api/tokens/another", undefined, bearer, "DELETE");
      assert.equal(refused.status, 403);
      const revoked = yield* send("/api/tokens/" + tokens[0]?.id, undefined, bearer, "DELETE");
      assert.equal(revoked.status, 200);
      const after = yield* send("/api/auth/session", undefined, bearer);
      assert.equal(after.status, 401);
    }).pipe(Effect.scoped),
);

it.live("refuses other destinations", () =>
  Effect.gen(function* () {
    const { start } = yield* fixture();
    for (const url of [
      "https://evil.example/",
      "http://localhost:9/",
      "usine-desktop://other",
      "http://127.0.0.1:9@other.test/",
    ]) {
      const response = yield* start(url);
      assert.equal(response.status, 400);
    }
  }).pipe(Effect.scoped),
);

it.live.each([DESKTOP_APP_ORIGIN, "myapp://client"])(
  "accepts only bearer credentials from %s",
  (appOrigin) =>
    Effect.gen(function* () {
      const { services, send } = yield* fixture();
      const headers = { origin: appOrigin };
      const preflight = yield* send(
        "/api/auth/session",
        undefined,
        {
          ...headers,
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
        "OPTIONS",
      );
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), appOrigin);
      assert.isNull(preflight.headers.get("access-control-allow-credentials"));
      const link = yield* services.authentication.link;
      const signed = yield* send("/api/auth/link/consume", { token: linkToken(link) });
      const refused = yield* send("/api/auth/session", undefined, {
        ...headers,
        cookie: cookie(signed),
      });
      assert.equal(refused.status, 401);
      const ok = yield* send("/api/auth/session", undefined, {
        ...headers,
        authorization: "Bearer " + localSecret,
      });
      assert.equal(ok.status, 200);
    }).pipe(Effect.scoped),
);

it.live.each(["cookie", "bearer"])(
  "requires setup authority on the app request for first enrollment with a %s",
  (credential) =>
    Effect.gen(function* () {
      const { send, create, services, signIn } = yield* fixture([]);
      const setupLink = yield* services.authentication.link;
      const refused = yield* send("/api/auth/link/consume", {
        token: linkToken(setupLink),
        as: "token",
      });
      assert.equal(refused.status, 403);
      assert.isNull(refused.headers.get("set-cookie"));
      const { headers, csrf } = yield* signIn;
      const authorized =
        credential === "cookie"
          ? { ...headers, "x-usine-csrf": csrf }
          : { authorization: "Bearer " + localSecret };
      for (const [credentials, admin] of [
        [credential === "cookie" ? headers : {}, false],
        [authorized, true],
      ] as const) {
        const id = yield* create(DESKTOP_APP_RETURN, credentials);
        const start = yield* send("/api/auth/github?app_request=" + id);
        const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
        const callback = yield* send("/api/auth/callback?state=" + state + "&code=ok", undefined, {
          cookie: cookie(start),
        });
        const members = yield* services.store.members;
        assert.lengthOf(members, admin ? 1 : 0);
        assert.equal(callback.status, 200);
        if (admin) {
          const redirect = yield* text(callback);
          assert.include(redirect, authorize + "?request=" + id);
        }
      }
    }).pipe(Effect.scoped),
);

const expiryRefusal = Effect.fn("Test.expiryRefusal")(function* (response: Response) {
  assert.equal(response.status, 400);
  const body = yield* read(response, Schema.Record(Schema.String, Schema.Json));
  assert.equal(body.code, "auth.expiry_in_past");
  return body;
});

it.effect("refuses an app request that expires now before returning a request ID", () =>
  Effect.gen(function* () {
    const { send } = yield* fixture();
    const response = yield* send("/api/auth/app/requests", {
      name: "desktop",
      challenge: verifierChallenge(verifier),
      returnTo: DESKTOP_APP_RETURN,
      expiresAt: yield* Clock.currentTimeMillis,
    });
    const body = yield* expiryRefusal(response);
    assert.notProperty(body, "request");
  }).pipe(Effect.scoped),
);

it.effect("refuses a device request that expires now before requesting a GitHub code", () =>
  Effect.gen(function* () {
    const { send, services } = yield* fixture();
    const response = yield* send("/api/auth/device", {
      name: "terminal",
      expiresAt: yield* Clock.currentTimeMillis,
    });
    const body = yield* expiryRefusal(response);
    assert.notProperty(body, "id");
    assert.notProperty(body, "userCode");
    assert.isEmpty(services.seen);
  }).pipe(Effect.scoped),
);

it.effect("refuses to issue a token that expires while device sign-in is pending", () =>
  Effect.gen(function* () {
    const { send } = yield* fixture();
    const flow = yield* send("/api/auth/device", {
      name: "terminal",
      expiresAt: (yield* Clock.currentTimeMillis) + 1000,
    });
    const { id } = yield* read(flow, Schema.Struct({ id: Schema.String }));
    yield* TestClock.adjust("1 second");
    const polled = yield* send("/api/auth/device/poll", { id });
    const body = yield* expiryRefusal(polled);
    assert.notProperty(body, "token");
  }).pipe(Effect.scoped),
);

it.effect("enforces device scopes and expiry and refuses device cookies for approval", () =>
  Effect.gen(function* () {
    const { send, create } = yield* fixture();
    const expiresAt = (yield* Clock.currentTimeMillis) + 3000;
    const scopes = [{ permission: "read", scope: { _tag: "Instance" } }];
    const flow = yield* send("/api/auth/device", { name: "terminal", scopes, expiresAt });
    const { id } = yield* read(flow, Schema.Struct({ id: Schema.String }));
    yield* TestClock.adjust("1 second");
    const polled = yield* send("/api/auth/device/poll", { id });
    const { token } = yield* read(polled, Schema.Struct({ token: Schema.String }));
    const bearer = { authorization: "Bearer " + token };
    const session = yield* send("/api/auth/session", undefined, bearer);
    const can = Schema.Struct({ allowed: Schema.Boolean });
    const access = yield* read(
      session,
      Schema.Struct({
        permissions: Schema.Array(Schema.Json),
        csrf: Schema.String,
        can: Schema.Struct({ tokens: can, revokeToken: can, createToken: can, setScopes: can }),
      }),
    );
    assert.deepEqual(access.permissions, scopes);
    assert.deepEqual(access.can, {
      tokens: { allowed: true },
      revokeToken: { allowed: true },
      createToken: { allowed: false },
      setScopes: { allowed: false },
    });
    const request = yield* create(DESKTOP_APP_RETURN);
    const consent = new URLSearchParams({ request, decision: "approve", csrf: access.csrf });
    const refused = yield* send(authorize, consent, { origin, cookie: "usine_session=" + token });
    assert.equal(refused.status, 401);
    yield* TestClock.adjust("2 seconds");
    assert.equal((yield* send("/api/auth/session", undefined, bearer)).status, 401);
  }).pipe(Effect.scoped),
);

it.effect.each(["correct", "swapped"])(
  "pairs concurrent approvals with their own return and verifier (%s)",
  (pairing) =>
    Effect.gen(function* () {
      const { create, send, signIn } = yield* fixture();
      const { headers, csrf } = yield* signIn;
      const other = "http://127.0.0.1:8123/return";
      const secondVerifier = "w".repeat(43);
      const first = yield* create(DESKTOP_APP_RETURN);
      const second = yield* create(other, {}, secondVerifier);
      const approve = Effect.fn("Test.approve")(function* (request: string, returnTo: string) {
        const consent = new URLSearchParams({ request, decision: "approve", csrf });
        const html = yield* send(authorize, consent, headers).pipe(Effect.flatMap(text));
        assert.include(html, returnTo + "?request=" + request);
        const code = /code=([\w-]+)/u.exec(html)?.[1] ?? "";
        assert.isNotEmpty(code);
        return code;
      });
      const secondCode = yield* approve(second, other);
      const firstCode = yield* approve(first, DESKTOP_APP_RETURN);
      const swapped = pairing === "swapped";
      const a = yield* send(exchangePath, {
        code: firstCode,
        verifier: swapped ? secondVerifier : verifier,
      });
      const b = yield* send(exchangePath, {
        code: secondCode,
        verifier: swapped ? verifier : secondVerifier,
      });
      assert.equal(a.status, swapped ? 401 : 200);
      assert.equal(b.status, swapped ? 401 : 200);
    }).pipe(Effect.scoped),
);

it.effect("bounds the return URL and scopes retained for app and device sign-in", () =>
  Effect.gen(function* () {
    const { send, start, services } = yield* fixture();
    const url = "http://127.0.0.1:8123/";
    assert.equal((yield* start(url.padEnd(2048, "a"))).status, 200);
    assert.equal((yield* start(url.padEnd(2049, "a"))).status, 400);
    for (const scopes of [
      Array.from({ length: 65 }, () => ({ permission: "read", scope: { _tag: "Instance" } })),
      [{ permission: "read", scope: { _tag: "Project", project: "a".repeat(257) } }],
    ]) {
      const device = yield* send("/api/auth/device", { name: "test", scopes });
      const app = yield* send("/api/auth/app/requests", {
        name: "test",
        returnTo: DESKTOP_APP_RETURN,
        challenge: verifierChallenge(verifier),
        scopes,
      });
      assert.equal(device.status, 400);
      assert.equal(app.status, 400);
    }
    assert.isEmpty(services.seen);
  }).pipe(Effect.scoped),
);

it.effect("limits pending device sign-ins per address and globally until slots reopen", () =>
  Effect.gen(function* () {
    const { send, services, fetch } = yield* fixture();
    const begin = (address: number) =>
      send("/api/auth/device", { name: "test" }, { "test-peer": "192.0.2." + address });
    const started = yield* begin(1);
    const first = yield* read(started, Schema.Struct({ id: Schema.String }));
    for (let i = 1; i < 8; i++) assert.equal((yield* begin(1)).status, 200);
    yield* TestClock.adjust("1 minute");
    const refused = yield* begin(1);
    assert.equal(refused.status, 429);
    const { code, message } = yield* read(
      refused,
      Schema.Struct({ code: Schema.String, message: Schema.String }),
    );
    assert.equal(code, "auth.device_request_limit");
    assert.equal(message, "Too many pending device sign-ins. Try again later.");
    assert.lengthOf(services.seen, 8);

    for (let address = 2; address <= 8; address++)
      for (let i = 0; i < 8; i++) assert.equal((yield* begin(address)).status, 200);
    const full = yield* begin(9);
    assert.equal(full.status, 429);
    assert.equal((yield* read(full, Schema.Struct({ code: Schema.String }))).code, code);
    const failure = yield* cliSignIn(
      InstanceDirectory.make("/nonexistent"),
      SignInCommand.make({ action: "device", origin: ServerOrigin.make(origin) }),
    ).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provide(NodeServices.layer),
      Effect.flip,
    );
    assert.equal(failure.message, message);
    assert.lengthOf(services.seen, 64);
    assert.equal((yield* send("/api/auth/device/poll", { id: first.id })).status, 200);
    assert.equal((yield* begin(1)).status, 200);
    yield* TestClock.adjust("15 minutes");
    assert.equal((yield* begin(2)).status, 200);
  }).pipe(Effect.scoped),
);

it.effect(
  "limits pending requests per address and globally without evicting setup or other clients",
  () =>
    Effect.gen(function* () {
      const { send, create, start } = yield* fixture([]);
      const peer = (i: number) => ({ "test-peer": "192.0.2." + i });
      const setup = yield* create(DESKTOP_APP_RETURN, {
        ...peer(1),
        authorization: "Bearer " + localSecret,
      });
      const other = yield* create(DESKTOP_APP_RETURN, peer(1));
      const fill = (address: number, count: number) =>
        Effect.forEach(
          Array.from({ length: count }),
          () => create(DESKTOP_APP_RETURN, peer(address)),
          { discard: true },
        );
      const limited = Effect.fn("Test.limited")(function* (address: number) {
        const response = yield* start(DESKTOP_APP_RETURN, peer(address));
        assert.equal(response.status, 429);
        const { code } = yield* read(response, Schema.Struct({ code: Schema.String }));
        assert.equal(code, "auth.app_request_limit");
      });
      yield* fill(2, 8);
      yield* limited(2);
      yield* fill(1, 6);
      for (let address = 3; address <= 8; address++) yield* fill(address, 8);
      yield* limited(9);
      for (const id of [setup, other])
        assert.equal((yield* send(authorize + "?request=" + id)).status, 200);
      yield* TestClock.adjust("10 minutes");
      yield* create(DESKTOP_APP_RETURN, peer(2));
    }).pipe(Effect.scoped),
);

it.effect("rejects expired codes and requests", () =>
  Effect.gen(function* () {
    const { create, send, signIn } = yield* fixture();
    const { headers, csrf } = yield* signIn;
    const start = create(DESKTOP_APP_RETURN);
    const request = yield* start;
    const consent = new URLSearchParams({ request, decision: "approve", csrf });
    const html = yield* send(authorize, consent, headers).pipe(Effect.flatMap(text));
    const code = /code=([\w-]+)/u.exec(html)?.[1] ?? "";
    assert.isNotEmpty(code);
    yield* TestClock.adjust("60 seconds");
    assert.equal((yield* send(exchangePath, { code, verifier })).status, 401);
    const pending = yield* start;
    yield* TestClock.adjust("10 minutes");
    assert.equal((yield* send(authorize + "?request=" + pending)).status, 404);
  }).pipe(Effect.scoped),
);

it.effect("refuses an expired setup request even when its GitHub state is still valid", () =>
  Effect.gen(function* () {
    const { create, send, services } = yield* fixture([]);
    const id = yield* create(DESKTOP_APP_RETURN, { authorization: "Bearer " + localSecret });
    yield* TestClock.adjust("1 minute");
    const start = yield* send("/api/auth/github?app_request=" + id);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
    yield* TestClock.adjust("9 minutes");
    const callback = yield* send("/api/auth/callback?state=" + state + "&code=ok", undefined, {
      cookie: cookie(start),
    });
    assert.equal(callback.status, 404);
    const members = yield* services.store.members;
    assert.deepEqual(members, []);
  }).pipe(Effect.scoped),
);
