import { TailnetAddress } from "@usine/core/worker";
import { Effect, Layer, Redacted } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { ProvisionerTailnet } from "../../../src/ssh/model.ts";

/** The tailnet credentials that the fake Tailscale API accepts. */
export const tailnet: ProvisionerTailnet = {
  gatewayAddress: TailnetAddress.make("100.64.0.2"),
  clientId: Redacted.make("test-client"),
  clientSecret: Redacted.make("test-client-secret"),
};

/**
 * Returns an in-memory Tailscale API and tailnet gateway. `over` sends other origins to another
 * client.
 */
export const fakeTailnet = () => {
  const calls: Array<{ method: string; path: string; body: string }> = [];
  const state = { refuseKeys: false, gatewayAnswers: true };
  const over = <E, R>(underlying: Layer.Layer<HttpClient.HttpClient, E, R>) =>
    Layer.effect(
      HttpClient.HttpClient,
      Effect.gen(function* () {
        const fallback = yield* HttpClient.HttpClient;
        return HttpClient.make((request, url) => {
          if (url.hostname !== "api.tailscale.com" && url.hostname !== tailnet.gatewayAddress)
            return fallback.execute(request);
          calls.push({
            method: request.method,
            path: url.pathname,
            body:
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
          });
          const response =
            url.hostname === tailnet.gatewayAddress
              ? new Response("", {
                  status: 401,
                  headers:
                    state.gatewayAnswers && request.headers.host === "git.gw.test"
                      ? { "x-usine-gateway-refusal": "missing-caller-token" }
                      : {},
                })
              : url.pathname.endsWith("/oauth/token")
                ? Response.json({ access_token: "test-access-token" })
                : request.method === "DELETE"
                  ? Response.json({})
                  : state.refuseKeys
                    ? Response.json(
                        { error: "test-client-secret must not appear in an error" },
                        { status: 403 },
                      )
                    : Response.json({ id: "key-id", key: "tskey-auth-test" });
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        });
      }),
    ).pipe(Layer.provide(underlying));
  const layer = over(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die(new Error("unexpected HTTP request"))),
    ),
  );
  return { calls, state, over, layer };
};
