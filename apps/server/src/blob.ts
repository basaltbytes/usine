import type { BlobSha, RepositoryName } from "@usine/core/repository";
import { GitHubBlobs } from "@usine/github/blobs";
import { OperatorHttpError } from "@usine/orchestrator/operator/http";
import { Clock, DateTime, Effect, Option } from "effect";
import { HttpServerResponse } from "effect/http";

/** A blob never changes, and only the browser of the caller who read it caches it. */
const CACHE_CONTROL = "private, max-age=31536000, immutable";

/**
 * Returns the response to a read of blob `sha` of `repository`: its text, cacheable without
 * expiry. A rate-limited GitHub answer becomes 503 with `Retry-After`. Check the caller's access
 * to the repository first: the response doesn't depend on who reads it.
 */
export const blobResponse = Effect.fn("Http.blobResponse")(function* (
  repository: RepositoryName,
  sha: BlobSha,
) {
  yield* Effect.annotateCurrentSpan({ repository, sha });
  const blobs = yield* Effect.serviceOption(GitHubBlobs);
  if (Option.isNone(blobs))
    return yield* OperatorHttpError.make({
      error: "BackendUnavailableError",
      message: "File contents are unavailable. Check the GitHub App credentials.",
    });
  return yield* blobs.value.read(repository, sha).pipe(
    Effect.map((text) =>
      HttpServerResponse.text(text, {
        contentType: "text/plain; charset=utf-8",
        headers: { "cache-control": CACHE_CONTROL },
      }),
    ),
    Effect.catchTag("GitHubRateLimitError", (error) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const seconds = Math.max(
          1,
          Math.ceil((DateTime.toEpochMillis(error.retryAt) - now) / 1_000),
        );
        yield* Effect.logWarning("GitHub limited a blob read; the caller retries later", {
          repository,
          sha,
          retryAfterSeconds: seconds,
        });
        return yield* HttpServerResponse.schemaJson(OperatorHttpError)(
          OperatorHttpError.make({ error: error._tag, message: error.message }),
          { status: 503, headers: { "retry-after": String(seconds) } },
        ).pipe(Effect.orDie);
      }),
    ),
    Effect.mapError((error) =>
      OperatorHttpError.make({ error: error._tag, message: error.message }),
    ),
  );
});
