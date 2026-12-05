import type { CompressedStepOutput } from "@usine/engine/step-outputs";
import { Effect } from "effect";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";
import { acceptsEncoding, decompressGzip } from "./compression.ts";

/** An output's content never changes, and only the browser of the caller who read it caches it. */
const CACHE_CONTROL = "private, max-age=31536000, immutable";

/**
 * Returns the response to a read of `stored`: its gzip body as it is stored, or the decoded JSON
 * when the request doesn't accept gzip, with an `ETag` of the SHA-256 of the JSON text. A request
 * whose `If-None-Match` names that tag gets 304 without a body.
 */
export const stepOutputResponse = Effect.fn("Http.stepOutputResponse")(function* (
  request: HttpServerRequest.HttpServerRequest,
  { output, gzip }: CompressedStepOutput,
) {
  yield* Effect.annotateCurrentSpan({
    runId: output.runId,
    attemptId: output.attemptId,
    output: output.name,
  });
  // Weak, so that the validator holds for both content encodings of the representation.
  const etag = `W/"${output.sha256}"`;
  const headers = {
    etag,
    "cache-control": CACHE_CONTROL,
    vary: "Accept-Encoding, Cookie, Authorization",
  };
  const matches = request.headers["if-none-match"]
    ?.split(",")
    .some((candidate) => candidate.trim().replace(/^W\//u, "") === `"${output.sha256}"`);
  if (matches === true) return HttpServerResponse.empty({ status: 304, headers });
  if (acceptsEncoding(request.headers["accept-encoding"], "gzip"))
    return HttpServerResponse.uint8Array(gzip, {
      contentType: "application/json",
      headers: { ...headers, "content-encoding": "gzip" },
    });
  const body = yield* decompressGzip(gzip).pipe(
    Effect.tapError((error) =>
      Effect.logError("A stored step output body is not valid gzip", {
        runId: output.runId,
        attemptId: output.attemptId,
        output: output.name,
        cause: String(error.cause),
      }),
    ),
    Effect.orDie,
  );
  yield* Effect.logDebug("Sent a step output without gzip; the request doesn't accept it", {
    runId: output.runId,
    output: output.name,
  });
  return HttpServerResponse.uint8Array(body, { contentType: "application/json", headers });
});
