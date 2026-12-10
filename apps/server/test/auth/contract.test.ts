import { assert, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { Effect } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { AccountApi } from "@usine/api";
import { authFixture, localSecret } from "./fixture.ts";

const app = Effect.gen(function* () {
  const services = yield* authFixture();
  const web = HttpRouter.toWebHandler(authenticatedRoutes(services).routes, {
    disableLogger: true,
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
  const request = (path: string, init?: RequestInit) =>
    Effect.promise(() => web.handler(new Request(`https://usine.example${path}`, init)));
  return { services, request };
});

it.live("signs a browser in with a link and sets its session and CSRF cookies", () =>
  Effect.gen(function* () {
    const { services, request } = yield* app;
    const url = yield* services.authentication.link;
    const link = new URL(url);
    const token = new URLSearchParams(link.hash.slice(1)).get("link") ?? "";
    const response = yield* request("/api/auth/link/consume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: jsonKey({ token }),
    });
    assert.equal(response.status, 200);
    const body = yield* Effect.promise(() => response.json());
    assert.deepEqual(body, { ok: true, bootstrap: false });
    const cookies = response.headers.getSetCookie();
    assert.lengthOf(cookies, 2);
    const [csrf, session] = cookies;
    assert.match(
      csrf ?? "",
      /^usine_csrf=[^;]+; Max-Age=2592000; Path=\/; Secure; SameSite=Strict$/u,
    );
    assert.match(
      session ?? "",
      /^usine_session=[^;]+; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Strict$/u,
    );
    assert.equal(response.headers.get("cache-control"), "no-store");
  }).pipe(Effect.scoped),
);

it.live("redirects a refused GitHub callback to the sign-in page with the reason", () =>
  Effect.gen(function* () {
    const { request } = yield* app;
    const location = `/sign-in?error=${encodeURIComponent(
      "GitHub sign-in could not be verified. Start sign-in again.",
    )}`;
    // A state that doesn't match the browser's cookie.
    const forged = yield* request("/api/auth/callback?state=forged&code=code");
    assert.equal(forged.status, 302);
    assert.equal(forged.headers.get("location"), location);
    // GitHub's answer when the member denies the authorization has no code.
    const denied = yield* request("/api/auth/callback?error=access_denied&state=forged");
    assert.equal(denied.status, 302);
    assert.equal(denied.headers.get("location"), location);
  }).pipe(Effect.scoped),
);

it("refuses a handler whose answer lacks a field of the success schema", () => {
  const consumeLink = HttpApiBuilder.handler(AccountApi, "authentication", "consumeLink", () =>
    // @ts-expect-error The success schema of consumeLink requires `bootstrap`.
    Effect.succeed({ ok: true as const }),
  );
  assert.isFunction(consumeLink);
});

/** Returns the `name=value` pairs of the `Set-Cookie` headers of `response`, as a `Cookie` header. */
const cookieHeader = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

const local = { authorization: `Bearer ${localSecret}`, "content-type": "application/json" };

it.live("reads a sign-in body as JSON whatever its content type", () =>
  Effect.gen(function* () {
    const { services, request } = yield* app;
    const linkToken = Effect.map(
      services.authentication.link,
      (url) => new URLSearchParams(new URL(url).hash.slice(1)).get("link") ?? "",
    );
    const first = yield* linkToken;
    const plain = yield* request("/api/auth/link/consume", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: jsonKey({ token: first }),
    });
    assert.equal(plain.status, 200);
    const answer = yield* Effect.promise(() => plain.json());
    assert.deepEqual(answer, { ok: true, bootstrap: false });
    // A byte body has no content type.
    const second = yield* linkToken;
    const body = new TextEncoder().encode(jsonKey({ token: second }));
    assert.isNull(
      new Request("https://usine.example/", { method: "POST", body }).headers.get("content-type"),
    );
    const bytes = yield* request("/api/auth/link/consume", { method: "POST", body });
    assert.equal(bytes.status, 200);
    assert.lengthOf(bytes.headers.getSetCookie(), 2);
  }).pipe(Effect.scoped),
);

it.live("expires the session and CSRF cookies on sign-out", () =>
  Effect.gen(function* () {
    const { services, request } = yield* app;
    const url = yield* services.authentication.link;
    const token = new URLSearchParams(new URL(url).hash.slice(1)).get("link") ?? "";
    const signedIn = yield* request("/api/auth/link/consume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: jsonKey({ token }),
    });
    const csrf = /usine_csrf=([^;]+)/u.exec(cookieHeader(signedIn))?.[1] ?? "";
    const response = yield* request("/api/auth/sign-out", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(signedIn),
        "x-usine-csrf": csrf,
      },
      body: "{}",
    });
    assert.equal(response.status, 200);
    const answer = yield* Effect.promise(() => response.json());
    assert.deepEqual(answer, { ok: true });
    const expired = "Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT";
    assert.deepEqual(response.headers.getSetCookie(), [
      `usine_session=; ${expired}`,
      `usine_csrf=; ${expired}`,
    ]);
  }).pipe(Effect.scoped),
);

it.live("refuses a body with a property that the group doesn't declare", () =>
  Effect.gen(function* () {
    const { request } = yield* app;
    const cases = [
      ["POST", "/api/auth/device", { name: "laptop", extra: 1 }, "Invalid request."],
      ["POST", "/api/members", { login: "bob", extra: 1 }, "Invalid request."],
      ["POST", "/api/setup/manifest", { name: "usine", nope: 1 }, "Invalid setup request."],
      [
        "POST",
        "/api/providers/disconnect",
        { target: "local", provider: "openai", extra: 1 },
        "Invalid provider connection request.",
      ],
    ] as const;
    for (const [method, path, body, message] of cases) {
      const response = yield* request(path, { method, headers: local, body: jsonKey(body) });
      assert.equal(response.status, 400, path);
      const answer = yield* Effect.promise(() => response.json());
      assert.deepEqual(answer, { error: "AuthenticationError", message }, path);
    }
  }).pipe(Effect.scoped),
);

it.live("refuses a member ID that doesn't decode", () =>
  Effect.gen(function* () {
    const { request } = yield* app;
    const response = yield* request("/api/members/abc", { method: "DELETE", headers: local });
    assert.equal(response.status, 400);
    const answer = yield* Effect.promise(() => response.json());
    assert.deepEqual(answer, { error: "AuthenticationError", message: "Invalid member ID." });
  }).pipe(Effect.scoped),
);

it.live("redirects an App creation callback without a code to setup with the reason", () =>
  Effect.gen(function* () {
    const { request } = yield* app;
    const response = yield* request("/api/setup/callback?state=s1");
    assert.equal(response.status, 302);
    assert.equal(
      response.headers.get("location"),
      `/setup?error=${encodeURIComponent("App creation could not be verified. Open setup and try again.")}`,
    );
    assert.deepEqual(response.headers.getSetCookie(), [
      "usine_app_state=; Max-Age=0; Path=/api/setup; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    ]);
  }).pipe(Effect.scoped),
);
