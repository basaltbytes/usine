import { NodeCrypto, NodeFileSystem } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { google, modelProviders } from "@usine/core/agent/provider";
import { jsonKey } from "@usine/core/json-key";
import {
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Layer,
  Logger,
  Option,
  Redacted,
  Ref,
  Stream,
} from "effect";
import {
  Headers,
  HttpClient,
  HttpClientResponse,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { Attachment, InstallationCredential } from "../src/attachment/attachment.ts";
import { Attachments } from "../src/attachment/store.ts";
import { CallerClaims, CallerTokens } from "../src/caller/caller.ts";
import { gatewayServices } from "../src/gateway.ts";
import { llmProviders } from "../src/node/environment.ts";
import { GatewayProxy, REFUSAL_HEADER } from "../src/proxy/proxy.ts";
import { ATTACHMENT, REPOSITORY, WORKER, secret, settingsLayer } from "./fixtures.ts";

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers.Headers;
}

class Upstream extends Context.Service<Upstream, { readonly sent: Ref.Ref<ReadonlyArray<Sent>> }>()(
  "@usine/gateway/test/google-slot.test/Upstream",
) {
  static readonly layer = Layer.effect(
    Upstream,
    Effect.map(Ref.make<ReadonlyArray<Sent>>([]), (sent) => ({ sent })),
  );
}

const fakeClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const { sent } = yield* Upstream;
    return HttpClient.make((request, url) =>
      Effect.gen(function* () {
        if (request.body._tag === "Stream")
          yield* request.body.stream.pipe(Stream.runDrain, Effect.orDie);
        yield* Ref.update(sent, (all) => [
          ...all,
          { method: request.method, url: url.toString(), headers: request.headers },
        ]);
        return HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 }));
      }),
    );
  }),
);

const send = (url: string, headers: Record<string, string>, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const proxy = yield* GatewayProxy;
    const request = HttpServerRequest.fromWeb(new Request(url, { ...init, headers }));
    const response = yield* proxy.handle.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        request.modify({ headers: Headers.set(request.headers, "host", new URL(url).host) }),
      ),
    );
    const answer = HttpServerResponse.toWeb(response);
    return {
      status: answer.status,
      headers: answer.headers,
      body: yield* Effect.promise(() => answer.text()),
    };
  });

describe("the Google slot", () => {
  const GOOGLE_KEY = "AIza-gateway-secret-key";
  const lines: Array<string> = [];
  const captureLogs = Logger.layer([
    Logger.make(({ message }) => {
      lines.push(jsonKey(message));
    }),
  ]);
  const googleProviders = llmProviders(modelProviders).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ GEMINI_API_KEY: GOOGLE_KEY }),
    ),
    Effect.provide([NodeFileSystem.layer, NodeCrypto.layer]),
    Effect.orDie,
  );
  const layer = Layer.unwrap(
    Effect.map(googleProviders, (providers) =>
      GatewayProxy.layer.pipe(
        Layer.provideMerge(gatewayServices),
        Layer.provide(fakeClient),
        Layer.provideMerge(Upstream.layer),
        Layer.provideMerge(settingsLayer(providers, undefined, undefined, modelProviders)),
        Layer.provideMerge(captureLogs),
        Layer.provide(NodeFileSystem.layer),
      ),
    ),
  );

  it.effect(
    "forwards Gemini Developer API routes with x-goog-api-key, strips query key parameters, and refuses unlisted paths or methods",
    () =>
      Effect.gen(function* () {
        lines.length = 0;
        const attachments = yield* Attachments;
        const callers = yield* CallerTokens;
        const now = yield* DateTime.now;
        yield* attachments.attach(
          Attachment.make({
            id: ATTACHMENT,
            worker: WORKER,
            repository: REPOSITORY,
            credential: InstallationCredential.make({
              token: secret("ghs_installationTokenForTests0123456789"),
            }),
            expiresAt: DateTime.add(now, { hours: 1 }),
          }),
        );
        const callerToken = yield* callers.issue(
          CallerClaims.make({ attachment: ATTACHMENT, worker: WORKER, repository: REPOSITORY }),
        );
        const caller = Redacted.value(callerToken);

        const stream = yield* send(
          `http://llm.gw.test/${google.slot}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&key=${caller}`,
          { "x-goog-api-key": caller, "content-type": "application/json" },
          { method: "POST", body: '{"contents":[]}' },
        );
        const list = yield* send(`http://llm.gw.test/${google.slot}/v1beta/models`, {
          "x-goog-api-key": caller,
        });
        const refusedPath = yield* send(
          `http://llm.gw.test/${google.slot}/v1beta/files`,
          { "x-goog-api-key": caller },
          { method: "GET" },
        );
        const refusedMethod = yield* send(
          `http://llm.gw.test/${google.slot}/v1beta/models/gemini-4-neon:streamGenerateContent`,
          { "x-goog-api-key": caller },
          { method: "GET" },
        );

        assert.deepStrictEqual(
          [
            stream.status,
            list.status,
            refusedPath.status,
            refusedPath.headers.get(REFUSAL_HEADER),
            refusedMethod.status,
            refusedMethod.headers.get(REFUSAL_HEADER),
          ],
          [200, 200, 404, "unsupported-path", 404, "unsupported-path"],
        );
        const { sent } = yield* Upstream;
        const forwarded = yield* Ref.get(sent);
        assert.deepStrictEqual(
          forwarded.map(({ method, url, headers }) => [
            method,
            url,
            Headers.get(headers, "x-goog-api-key"),
          ]),
          [
            [
              "POST",
              "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
              Option.some(GOOGLE_KEY),
            ],
            [
              "GET",
              "https://generativelanguage.googleapis.com/v1beta/models",
              Option.some(GOOGLE_KEY),
            ],
          ],
        );
        const logged = lines.join("\n");
        for (const secretValue of [caller, GOOGLE_KEY]) assert.notInclude(logged, secretValue);

        const stripped = yield* callers.withoutCallerTokens(
          Headers.fromInput({
            "x-goog-api-key": caller,
            "x-custom": "keep",
          }),
        );
        assert.isTrue(Option.isNone(Headers.get(stripped, "x-goog-api-key")));
        assert.deepStrictEqual(Headers.get(stripped, "x-custom"), Option.some("keep"));

        const preserved = yield* callers.withoutCallerTokens(
          Headers.fromInput({
            "x-goog-api-key": "user-own-key",
          }),
        );
        assert.deepStrictEqual(
          Headers.get(preserved, "x-goog-api-key"),
          Option.some("user-own-key"),
        );
      }).pipe(Effect.provide(layer)),
  );
});
