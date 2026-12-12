import { NodeHttpServer } from "@effect/platform-node";
import { coreMessage } from "@usine/api/messages";
import { Console, Context, Deferred, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
// The Node server adapter needs a native HTTP server constructor.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { openBrowser } from "../cli.ts";
import { randomSecret, verifierChallenge } from "./crypto.ts";
import { authorizePath } from "./app.ts";
import { page } from "./page.ts";
import { AppRequestId, AuthApi } from "@usine/api/auth";

export const browserSignIn = Effect.fn("Cli.browserSignIn")(function* <E, R>(
  origin: string,
  post: <A, I>(
    path: string,
    payload: Readonly<Record<string, string>>,
    schema: Schema.Codec<A, I>,
  ) => Effect.Effect<A, E, R>,
) {
  const context = yield* Layer.build(
    NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }),
  );
  const listener = Context.get(context, HttpServer.HttpServer);
  if (listener.address._tag === "UnixPathAddress")
    return yield* Effect.die("Expected a TCP listener");
  const verifier = Redacted.value(randomSecret());
  const { request } = yield* post(
    AuthApi.endpoints.appRequest.path,
    {
      name: "usine CLI",
      challenge: verifierChallenge(verifier),
      returnTo: `http://127.0.0.1:${listener.address.port}/return`,
    },
    Schema.Struct({ request: AppRequestId }),
  );
  const result = yield* Deferred.make<Option.Option<string>>();
  yield* listener.serve(
    Effect.gen(function* () {
      const incoming = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(incoming.url, "http://127.0.0.1");
      const code = url.searchParams.get("code");
      const denied = url.searchParams.get("error") === "denied";
      if (
        incoming.method !== "GET" ||
        url.pathname !== "/return" ||
        url.searchParams.get("request") !== request ||
        (!denied && (code === null || code === ""))
      )
        return HttpServerResponse.empty({ status: 400 });
      const accepted = yield* Deferred.succeed(
        result,
        denied ? Option.none() : Option.fromNullOr(code),
      );
      if (!accepted) return HttpServerResponse.empty({ status: 400 });
      return page(coreMessage(denied ? "auth.app_denied" : "auth.app_terminal", {}).message);
    }),
  );
  const url = origin + authorizePath(request);
  yield* Console.log(`Open ${url} to sign in.`);
  yield* openBrowser(url).pipe(
    Effect.catch((error) =>
      Effect.logInfo("Open the printed URL in a browser", { command: error.command }),
    ),
  );
  const code = yield* Deferred.await(result).pipe(Effect.timeout("10 minutes"));
  if (Option.isNone(code)) return Option.none<string>();
  const response = yield* post(
    AuthApi.endpoints.appToken.path,
    { code: code.value, verifier },
    Schema.Struct({ token: Schema.NonEmptyString }),
  );
  return Option.some(response.token);
});
