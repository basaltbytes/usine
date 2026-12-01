// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import { assert } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { Effect } from "effect";
import { Base64Url } from "effect/encoding";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

/** A request that the fake upstream received. */
export interface Received {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** How the fake upstream answers a request: a status and a JSON body. */
export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/**
 * Serves a fake provider upstream and token endpoint on a loopback port for the scope, which
 * records each request in `received` and answers with `answer`. Returns its base URL.
 */
export const fakeUpstream = (
  received: Array<Received>,
  answer: (request: Received) => Answer = () => ({ status: 200, body: { ok: true } }),
) =>
  Effect.gen(function* () {
    const server = yield* NodeHttpServer.make(() => createServer(), {
      host: "127.0.0.1",
      port: 0,
    });
    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.text.pipe(Effect.orDie);
        const entry = {
          path: new URL(request.url, "http://upstream").pathname,
          headers: { ...request.headers },
          body,
        };
        received.push(entry);
        const answered = answer(entry);
        return HttpServerResponse.jsonUnsafe(answered.body, { status: answered.status });
      }),
    );
    const address = server.address;
    assert(address._tag === "InetAddressV4");
    return `http://127.0.0.1:${address.port}`;
  });

/**
 * Serves an upstream on a loopback port for the scope that answers every request with a `307`
 * to the same path at `target`. Returns its base URL.
 */
export const redirectingUpstream = (target: string) =>
  Effect.gen(function* () {
    const server = yield* NodeHttpServer.make(() => createServer(), {
      host: "127.0.0.1",
      port: 0,
    });
    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = new URL(request.url, "http://upstream").pathname;
        return HttpServerResponse.empty({ status: 307, headers: { location: `${target}${path}` } });
      }),
    );
    const address = server.address;
    assert(address._tag === "InetAddressV4");
    return `http://127.0.0.1:${address.port}`;
  });

/** Returns an unsigned JWT that expires at `exp`, in seconds since the epoch, for `account`. */
export const accessToken = (exp: number, account = "account-1", nonce = "") =>
  [
    Base64Url.encode(jsonKey({ alg: "none" })),
    Base64Url.encode(
      jsonKey({ exp, nonce, "https://api.openai.com/auth": { chatgpt_account_id: account } }),
    ),
    "signature",
  ].join(".");
