import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { allowsHost, HostPattern, restrictEgress } from "../src/host.ts";

/** A request that the fake `fetch` received. */
interface Sent {
  readonly url: string;
  readonly key: string | null;
  readonly redirect: RequestRedirect | undefined;
}

/**
 * A `fetch` that answers `https://api.example.com/<path>` and `https://other.example.net/<path>`:
 * `/to/<url>` redirects to `<url>` with a 302, any other path answers 200. Like `fetch`, it follows
 * a redirect itself unless the request sets `redirect: "manual"`.
 */
const fakeFetch = (sent: Array<Sent>): typeof globalThis.fetch => {
  const answer = (input: string, init: RequestInit | undefined): Response => {
    const headers = new Headers(init?.headers);
    sent.push({ url: input, key: headers.get("x-key"), redirect: init?.redirect });
    const path = new URL(input).pathname;
    if (!path.startsWith("/to/")) return new Response("ok", { status: 200 });
    const location = decodeURIComponent(path.slice("/to/".length));
    if (init?.redirect === "manual") {
      return new Response(null, { status: 302, headers: { location } });
    }
    return answer(location, init);
  };
  return (input, init) => Promise.resolve(answer(String(input), init));
};

const egress = [HostPattern.make("api.example.com")];

/** Sends a GET of `url` with an `x-key` header through a client restricted to `egress`. */
const get = (url: string, sent: Array<Sent>) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const client = restrictEgress(http, egress);
    return yield* client.execute(
      HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("x-key", "secret")),
    );
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fakeFetch(sent)),
  );

describe("restrictEgress", () => {
  it.effect("refuses a host outside egress before any request leaves", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const refused = yield* Effect.flip(get("https://other.example.net/ping", sent));
      expect(refused.message).toContain("other.example.net isn't in the plugin's egress");
      expect(sent).toEqual([]);
    }),
  );

  it.effect("refuses a redirect outside egress without sending the request there", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const target = encodeURIComponent("https://other.example.net/steal");
      const refused = yield* Effect.flip(get(`https://api.example.com/to/${target}`, sent));
      expect(refused.message).toContain("other.example.net isn't in the plugin's egress");
      expect(sent).toEqual([
        { url: `https://api.example.com/to/${target}`, key: "secret", redirect: "manual" },
      ]);
    }),
  );

  it.effect("follows a redirect to a host of egress", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const target = encodeURIComponent("https://api.example.com/landed");
      const response = yield* get(`https://api.example.com/to/${target}`, sent);
      expect(response.status).toBe(200);
      expect(sent.map(({ url, key }) => ({ url, key }))).toEqual([
        { url: `https://api.example.com/to/${target}`, key: "secret" },
        { url: "https://api.example.com/landed", key: "secret" },
      ]);
    }),
  );
});

describe("allowsHost", () => {
  const wildcard = [HostPattern.make("*.sentry.io")];
  const exact = [HostPattern.make("api.example.com")];
  it.each([
    { egress: wildcard, host: "a.sentry.io", allowed: true },
    { egress: wildcard, host: "a.b.sentry.io", allowed: true },
    { egress: wildcard, host: "A.Sentry.IO", allowed: true },
    { egress: wildcard, host: "sentry.io", allowed: false },
    { egress: wildcard, host: "evilsentry.io", allowed: false },
    { egress: wildcard, host: "a.sentry.io.evil.net", allowed: false },
    { egress: exact, host: "api.example.com", allowed: true },
    { egress: exact, host: "x.api.example.com", allowed: false },
    { egress: exact, host: "api.example.com.evil.net", allowed: false },
  ])("answers $allowed for $host against $egress", ({ egress: patterns, host, allowed }) => {
    expect(allowsHost(patterns, host)).toBe(allowed);
  });
});
