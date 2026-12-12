import { jsonKey } from "@usine/core/json-key";
import { TokenName } from "../../src/auth/model.ts";
import { assert, it } from "@effect/vitest";
import { Clock, Effect, Layer, Option, Schema, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { appSignIn } from "../../src/auth/app.ts";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { DESKTOP_APP_RETURN, DESKTOP_APP_ORIGIN } from "@usine/api/desktop";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { verifierChallenge } from "../../src/auth/crypto.ts";
import { securityMiddleware } from "../../src/security.ts";
import { alice, authFixture, localSecret } from "./fixture.ts";
import { cookie, linkToken } from "./requests.ts";

const origin = "https://usine.example";
const verifier = "v".repeat(43);
const fixture = Effect.fn("App.fixture")(function* (empty: boolean = false) {
  const services = yield* authFixture(empty ? [] : [alice]);
  const app = HttpRouter.toWebHandler(
    Layer.merge(authenticatedRoutes(services).routes, securityMiddleware(services.authentication)),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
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
      return app.handler(new Request(origin + path, options));
    });
  const start = (returnTo: string, headers: Record<string, string> = {}) =>
    send(
      "/api/auth/app/requests",
      {
        returnTo,
        name: "<script>alert(1)</script>",
        challenge: verifierChallenge(verifier),
        scopes: [{ permission: "read", scope: { _tag: "Instance" } }],
      },
      headers,
    );
  const create = (returnTo: string, headers?: Record<string, string>) =>
    start(returnTo, headers).pipe(
      Effect.flatMap((response) => Effect.promise(() => response.json())),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ request: Schema.String }))),
      Effect.map(({ request }) => request),
    );
  return { services, send, start, create };
});

const text = (response: Response) => Effect.promise(() => response.text());
const authorize = "/api/auth/app/authorize";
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
      const exchange = send("/api/auth/app/token", { code, verifier });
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

it.live("refuses other destinations and ignores cookies from the desktop origin", () =>
  Effect.gen(function* () {
    const { services, send, start } = yield* fixture();
    for (const url of [
      "https://evil.example/",
      "http://localhost:9/",
      "usine-desktop://other",
      "http://127.0.0.1:9@other.test/",
    ]) {
      const response = yield* start(url);
      assert.equal(response.status, 400);
    }
    const headers = { origin: DESKTOP_APP_ORIGIN };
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

it.live(
  "requires setup authority on the app request for first enrollment and refreshes after GitHub",
  () =>
    Effect.gen(function* () {
      const { send, create, services } = yield* fixture(true);
      const setupLink = yield* services.authentication.link;
      const refused = yield* send("/api/auth/link/consume", {
        token: linkToken(setupLink),
        as: "token",
      });
      assert.equal(refused.status, 403);
      assert.isNull(refused.headers.get("set-cookie"));
      for (const admin of [false, true]) {
        const id = yield* create(
          DESKTOP_APP_RETURN,
          admin ? { authorization: "Bearer " + localSecret } : {},
        );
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

it.effect("expires a narrowed device token", () =>
  Effect.gen(function* () {
    const { authentication } = yield* authFixture();
    const now = yield* Clock.currentTimeMillis;
    const name = TokenName.make("terminal");
    const flow = yield* authentication.startDevice({
      name,
      scopes: [],
      expiresAt: now + 3000,
    });
    yield* TestClock.adjust("1 second");
    const token = yield* authentication.pollDevice(Redacted.value(flow.id));
    assert(Option.isSome(token));
    const secret = Redacted.value(token.value.secret);
    const access = yield* authentication.authenticate(secret);
    assert.deepEqual(access.permissions, []);
    yield* TestClock.adjust("2 seconds");
    const expired = yield* authentication.authenticate(secret).pipe(Effect.flip);
    assert.equal(expired.code, "auth.unauthenticated");
  }).pipe(Effect.scoped),
);

it.effect(
  "evicts the oldest request and rejects expired requests, expired codes and incorrect verifiers",
  () =>
    Effect.gen(function* () {
      const { authentication } = yield* authFixture();
      const flow = appSignIn(authentication);
      const link = yield* authentication.link;
      const session = yield* authentication.consumeLink(linkToken(link));
      const request = HttpServerRequest.fromWeb(
        new Request(origin + authorize, {
          method: "POST",
          headers: { origin, cookie: `usine_session=${Redacted.value(session.secret)}` },
        }),
      );
      const start = flow.create(
        {
          returnTo: DESKTOP_APP_RETURN,
          name: TokenName.make("desktop"),
          challenge: verifierChallenge(verifier),
        },
        request,
      );
      const oldest = yield* start;
      yield* Effect.forEach(Array.from({ length: 64 }), () => start, { discard: true });
      const first = yield* flow.authorize(oldest.request, request);
      assert.equal(first.status, 404);
      for (const wrong of [true, false]) {
        const current = yield* start;
        const response = yield* flow.decide(current.request, session.csrf, "approve", request);
        const page = HttpServerResponse.toWeb(response);
        const body = yield* text(page);
        const code = /code=([\w-]+)/u.exec(body)?.[1] ?? "";
        assert.isNotEmpty(code);
        if (!wrong) yield* TestClock.adjust("60 seconds");
        const invalid = yield* flow.exchange(code, wrong ? "another" : verifier).pipe(Effect.flip);
        assert.equal(invalid.code, "auth.app_code_refused");
      }
      const pending = yield* start;
      yield* TestClock.adjust("11 minutes");
      const expired = yield* flow.authorize(pending.request, request);
      assert.equal(expired.status, 404);
    }).pipe(Effect.scoped),
);
