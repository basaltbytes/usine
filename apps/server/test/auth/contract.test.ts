import { assert, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { Effect } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { AccountApi } from "../../src/openapi.ts";
import { authFixture } from "./fixture.ts";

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
