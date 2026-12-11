import type { BlobSha, RepositoryName } from "@usine/core/repository";
import { GitHubBlobs } from "@usine/github/blobs";
import {
  BlobNotFound,
  BlobNotText,
  BlobTooLarge,
  CodeHostRateLimited,
  Unavailable,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Clock, DateTime, Effect, Option } from "effect";
import { HttpServerResponse } from "effect/http";
import type { GitHubError } from "@usine/github/identity";
import type { ApiErrorOf } from "@usine/orchestrator/operator/http";
import { failWithApiError } from "./operator/failure.ts";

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
  if (Option.isNone(blobs)) return yield* apiError(Unavailable, { feature: "file_contents" });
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
        return yield* HttpServerResponse.schemaJson(CodeHostRateLimited)(
          apiError(CodeHostRateLimited, {
            operation: error.operation,
            retryAt: DateTime.formatIso(error.retryAt),
          }),
          { status: CodeHostRateLimited.status, headers: { "retry-after": String(seconds) } },
        ).pipe(Effect.orDie);
      }),
    ),
    Effect.catch(
      (
        error,
      ): Effect.Effect<
        never,
        BlobNotFound | BlobTooLarge | BlobNotText | ApiErrorOf<GitHubError>
      > => {
        switch (error._tag) {
          case "BlobNotFoundError":
            return Effect.fail(apiError(BlobNotFound, { repository, sha }));
          case "BlobTooLargeError":
            return Effect.fail(apiError(BlobTooLarge, { repository, sha }));
          case "BlobNotTextError":
            return Effect.fail(apiError(BlobNotText, { repository, sha }));
          default:
            return failWithApiError(error);
        }
      },
    ),
  );
});
