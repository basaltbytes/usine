import { type CompressedStepOutput, decompress } from "@usine/engine/step-outputs";
import { Effect } from "effect";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";
import { acceptsEncoding } from "./compression.ts";

/** An output's content never changes, and only the browser of the caller who read it caches it. */
const CACHE_CONTROL = "private, max-age=31536000, immutable";

/**
 * Returns the response to a read of `stored`: its gzip body as it is stored, or the decoded JSON
 * when the request doesn't accept gzip, with an `ETag` of the SHA-256 of the JSON text, which
 * `conditionalReads` validates. Fails with `EnginePersistenceError` for a corrupt stored body.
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
  const headers = {
    // Weak, so that the validator holds for both content encodings of the representation.
    etag: `W/"${output.sha256}"`,
    "cache-control": CACHE_CONTROL,
    vary: "Accept-Encoding",
  };
  if (acceptsEncoding(request.headers["accept-encoding"], "gzip"))
    return HttpServerResponse.uint8Array(gzip, {
      contentType: "application/json",
      headers: { ...headers, "content-encoding": "gzip" },
    });
  const text = yield* decompress(gzip).pipe(
    Effect.tapError((error) =>
      Effect.logError("A stored step output body is not valid gzip", {
        runId: output.runId,
        attemptId: output.attemptId,
        output: output.name,
        cause: String(error.cause),
      }),
    ),
  );
  yield* Effect.logDebug("Sent a step output without gzip; the request doesn't accept it", {
    runId: output.runId,
    output: output.name,
  });
  return HttpServerResponse.text(text, { contentType: "application/json", headers });
});
