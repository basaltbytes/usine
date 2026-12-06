// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

/**
 * Validates private JSON reads after authorization and response encoding. A response whose handler
 * set an `ETag` keeps it and its `Cache-Control`. The others get the SHA-256 of their body as their
 * validator and `private, no-cache`.
 */
export const conditionalReads = HttpRouter.middleware((handler) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method === "GET") {
      yield* HttpEffect.appendPreResponseHandler((_, response) => {
        if (
          response.status !== 200 ||
          response.body._tag !== "Uint8Array" ||
          response.body.contentType !== "application/json"
        )
          return Effect.succeed(response);
        const validator =
          response.headers.etag === undefined
            ? {
                // Weak, so that the validator holds for every content encoding of the representation.
                etag: `W/"${createHash("sha256").update(response.body.body).digest("hex")}"`,
                "cache-control": "private, no-cache",
              }
            : {
                etag: response.headers.etag,
                "cache-control": response.headers["cache-control"] ?? "private, no-cache",
              };
        const tag = validator.etag.replace(/^W\//u, "");
        const headers = {
          ...validator,
          vary: [response.headers.vary, "Cookie", "Authorization", "x-usine-view"]
            .filter(Boolean)
            .join(", "),
        };
        const matches = request.headers["if-none-match"]
          ?.split(",")
          .some(
            (candidate) =>
              candidate.trim().replace(/^W\//u, "") === tag || candidate.trim() === "*",
          );
        return Effect.succeed(
          matches === true
            ? HttpServerResponse.empty({ status: 304, headers })
            : HttpServerResponse.setHeaders(response, headers),
        );
      });
    }
    return yield* handler;
  }),
);
