// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { catalog } from "@usine/agents/harness";
import type { ModelId } from "@usine/core/agent/brain";
import {
  type ModelProviderCatalog,
  type SlotTarget,
  upstreamSearch,
} from "@usine/core/agent/provider";
import { SupervisorLimits } from "@usine/core/worker";
import { CALLER_CREDENTIAL_HEADERS } from "@usine/gateway/admin";
import { Effect, Option, Result, Schema, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { ModelRoute } from "./route.ts";

export const MAX_RELAY_CONNECTIONS = 8;

/** The path that the sandbox's startup check requests, which the relay refuses as any other. */
export const RELAY_CHECK_PATH = "/usine-startup-check";

export const modelRelayServer = () => {
  const server = createServer({
    requestTimeout: 30_000,
    headersTimeout: 10_000,
    maxHeaderSize: 16_384,
  });
  server.maxConnections = MAX_RELAY_CONNECTIONS;
  return server;
};

/**
 * Returns the provider and path of a model request for a route under the slot of one of
 * `providers`, such as `/anthropic-messages/v1/messages`. A path under a provider ID, as before
 * slots, is refused.
 */
const relayedRoute = (providers: ModelProviderCatalog, path: string): Option.Option<SlotTarget> =>
  Option.filter(
    providers.target(path),
    ({ provider, rest, legacy }) => !legacy && Option.isSome(provider.protocolFor(rest)),
  );

const requestOnlyHeaders: ReadonlySet<string> = new Set([
  ...CALLER_CREDENTIAL_HEADERS,
  ...catalog.providers.keyHeaders,
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
]);
const connectionHeaders = new Set(["connection", "keep-alive", "transfer-encoding"]);
const refusal = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { type: "usine_model_relay", message } }, { status });
const decodeModel = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Struct({ model: Schema.String })),
);
const decodeJsonObject = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const GOOGLE_MODEL_ACTION = /^\/v1beta\/models\/([^/:]+):/u;

/** Extracts the requested model ID from a Google path (`/v1beta/models/<model>:<action>`) or JSON body. */
const requestedModelOf = (forward: SlotTarget, body: string): Option.Option<string> => {
  const protocol = forward.provider.protocolFor(forward.rest);
  if (Option.isSome(protocol) && protocol.value.protocol === "google-generate-content") {
    const match = GOOGLE_MODEL_ACTION.exec(forward.rest);
    if (match?.[1] !== undefined && Result.isSuccess(decodeJsonObject(body)))
      return Option.some(match[1]);
    return Option.none();
  }
  const parsed = decodeModel(body);
  return Result.isSuccess(parsed) ? Option.some(parsed.success.model) : Option.none();
};

/** Forwards bounded requests for the configured model without caller credentials. */
export const relayModelRequest = Effect.fn("SupervisorModelRelay.request")(
  function* (route: ModelRoute, model: ModelId, limits = SupervisorLimits.make({})) {
    const maxBodyBytes = limits.modelRequestMib * 1024 ** 2;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const parsedUrl = new URL(request.url, "http://model-relay");
    const path = parsedUrl.pathname;
    const forward =
      request.method === "POST" ? relayedRoute(catalog.providers, path) : Option.none();
    if (Option.isNone(forward)) {
      if (path === RELAY_CHECK_PATH)
        yield* Effect.logInfo("The supervisor model relay answered the startup check's request");
      else
        yield* Effect.logWarning("The supervisor model relay refused a path", {
          method: request.method,
          path,
        });
      return refusal(404, "The model relay serves model requests only");
    }
    let bytes = 0;
    const chunks: Array<Uint8Array> = [];
    yield* request.stream.pipe(
      Stream.runForEachWhile((chunk) => {
        bytes += chunk.byteLength;
        if (bytes > maxBodyBytes) return Effect.succeed(false);
        chunks.push(chunk);
        return Effect.succeed(true);
      }),
    );
    if (bytes > maxBodyBytes) {
      yield* Effect.logWarning("The supervisor model relay refused an oversized body", { bytes });
      return refusal(
        413,
        `The model request exceeds ${limits.modelRequestMib} MiB; increase settings.supervisor_limits.model_request_mib`,
      );
    }
    const body = Buffer.concat(chunks).toString("utf8");
    const requestedModel = requestedModelOf(forward.value, body);
    if (Option.isNone(requestedModel)) {
      yield* Effect.logWarning("The supervisor model relay refused an invalid JSON model request", {
        bytes,
      });
      return refusal(400, "Expected a JSON model request");
    }
    if (requestedModel.value !== model) {
      yield* Effect.logWarning("The supervisor model relay refused another model", {
        requestedModel: requestedModel.value,
        model,
      });
      return refusal(403, "The model relay serves the configured supervisor model only");
    }
    const headers = Object.fromEntries(
      Object.entries(request.headers).filter(([name]) => !requestOnlyHeaders.has(name)),
    );
    const protocol = forward.value.provider.protocolFor(forward.value.rest);
    const search =
      Option.isSome(protocol) && protocol.value.protocol === "google-generate-content"
        ? upstreamSearch(parsedUrl.search)
        : "";
    const response = yield* route.request(
      forward.value.provider.slot,
      `${forward.value.rest}${search}`,
      body,
      headers,
    );
    const kept = new Headers();
    response.headers.forEach((value, name) => {
      if (!connectionHeaders.has(name)) kept.append(name, value);
    });
    return HttpServerResponse.fromWeb(
      new Response(response.body, { status: response.status, headers: kept }),
    );
  },
  (effect) =>
    effect.pipe(
      Effect.catchTags({
        ModelRouteError: (error) =>
          Effect.logWarning("The supervisor model route failed", {
            message: error.message,
          }).pipe(Effect.as(refusal(502, "The model route is unavailable"))),
        HttpServerError: () =>
          Effect.logWarning("The supervisor model relay could not read the request body").pipe(
            Effect.as(refusal(400, "The model relay could not read the request body")),
          ),
      }),
    ),
);
