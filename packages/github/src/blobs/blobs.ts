import { BlobSha, RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import {
  type Brand,
  Cache,
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { GitHubApiError, GitHubError } from "../error.ts";
import { GitHubIdentity } from "../identity/identity.ts";
import { API_ROOT, authorized, statusError, transportError } from "../http.ts";
import { retryTransientRequest } from "../retry.ts";
import { BlobCache } from "./cache.ts";
import { BLOB_BYTES, BlobNotFoundError, BlobNotTextError, BlobTooLargeError } from "./model.ts";

export { BLOB_BYTES, BlobNotFoundError, BlobNotTextError, BlobTooLargeError } from "./model.ts";

/** The blob cache's default size bound: 256 MB. */
const CACHE_BYTES = 256 * 1024 * 1024;
/** The most blob requests to GitHub in flight at once. */
const IN_FLIGHT = 4;

class BlobRead extends Schema.Class<BlobRead, Brand.Brand<"@usine/github/blobs/BlobRead">>(
  "BlobRead",
)({ repository: RepositoryName, sha: BlobSha }) {}

/** The errors of a blob read. */
export type BlobError = GitHubError | BlobNotFoundError | BlobTooLargeError | BlobNotTextError;

/**
 * Reads the text of a blob of a repository by its SHA, with installation authentication. A blob
 * never changes, so the text is cached on disk by repository and SHA, and a cached blob makes no
 * GitHub request. Doesn't retry a rate-limited request.
 */
export class GitHubBlobs extends Context.Service<
  GitHubBlobs,
  {
    readonly read: (repository: RepositoryName, sha: BlobSha) => Effect.Effect<string, BlobError>;
  }
>()("@usine/github/blobs/blobs/GitHubBlobs") {
  /** Caches blobs in `directory`, within `cacheBytes` bytes (256 MB by default). */
  static readonly layer = (options: { readonly directory: string; readonly cacheBytes?: number }) =>
    Layer.effect(
      GitHubBlobs,
      Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        const http = yield* HttpClient.HttpClient;
        const cache = yield* BlobCache;
        const inFlight = yield* Semaphore.make(IN_FLIGHT);

        const send = Effect.fn("GitHubBlobs.send")(function* ({ repository, sha }: BlobRead) {
          const token = yield* identity.token;
          const response = yield* http
            .execute(
              HttpClientRequest.get(`${API_ROOT}/repos/${repository}/git/blobs/${sha}`).pipe(
                authorized(token.value),
                // The raw form has no base64 overhead, and the endpoint serves blobs up to 100 MB.
                HttpClientRequest.setHeader("accept", "application/vnd.github.raw+json"),
              ),
            )
            .pipe(Effect.mapError((error) => transportError("read-blob", error)));
          if (response.status !== 200) {
            const now = yield* Clock.currentTimeMillis;
            return yield* statusError("read-blob", response, now);
          }
          return response;
        }, retryTransientRequest);

        const fetch = Effect.fn("GitHubBlobs.fetch")(function* (read: BlobRead) {
          const { repository, sha } = read;
          yield* Effect.annotateCurrentSpan({ repository, sha });
          const tooLarge = BlobTooLargeError.make({
            repository,
            sha,
            message: `The file is larger than ${BLOB_BYTES / 1024 / 1024} MiB.`,
          });
          const response = yield* send(read).pipe(
            Effect.catchTag("GitHubApiError", (error) =>
              Option.exists(error.status, (status) => status === 404)
                ? Effect.fail<BlobNotFoundError | GitHubApiError>(
                    BlobNotFoundError.make({
                      repository,
                      sha,
                      message: `${repository} has no blob ${sha}, or the GitHub App can't read the repository.`,
                    }),
                  )
                : Effect.fail(error),
            ),
          );
          const length = Number(response.headers["content-length"] ?? Number.NaN);
          if (Number.isFinite(length) && length > BLOB_BYTES) return yield* tooLarge;
          const body = yield* response.stream.pipe(
            Stream.mapError((error) => transportError("read-blob", error)),
            Stream.runFoldEffect(
              () => ({ chunks: new Array<Uint8Array>(), bytes: 0 }),
              (body, chunk) => {
                const bytes = body.bytes + chunk.byteLength;
                if (bytes > BLOB_BYTES) return Effect.fail(tooLarge);
                body.chunks.push(chunk);
                return Effect.succeed({ chunks: body.chunks, bytes });
              },
            ),
          );
          const data = new Uint8Array(body.bytes);
          let offset = 0;
          for (const chunk of body.chunks) {
            data.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const text = yield* Effect.try({
            // Keeps a byte order mark, so the text is the file's exact content.
            try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data),
            catch: () =>
              BlobNotTextError.make({ repository, sha, message: "The file isn't UTF-8 text." }),
          });
          yield* Effect.logDebug("Read a blob from GitHub", { repository, sha, bytes: body.bytes });
          yield* cache.put(repository, sha, text);
          return text;
        });

        // A zero time-to-live shares a request between concurrent reads of one blob without
        // keeping its result; the disk cache keeps the text.
        const pending = yield* Cache.makeWith(
          (read: BlobRead) => inFlight.withPermit(fetch(read)),
          { capacity: Number.POSITIVE_INFINITY, timeToLive: () => 0 },
        );

        return {
          read: Effect.fn("GitHubBlobs.read")(function* (repository: RepositoryName, sha: BlobSha) {
            yield* Effect.annotateCurrentSpan({ repository, sha });
            const read = BlobRead.make({
              repository: RepositoryName.make(canonicalRepositoryName(repository)),
              sha,
            });
            const cached = yield* cache.get(read.repository, sha);
            if (Option.isSome(cached)) {
              yield* Effect.logDebug("Read a blob from the disk cache", { repository, sha });
              return cached.value;
            }
            return yield* Cache.get(pending, read).pipe(
              Effect.tapError((error) =>
                Effect.logInfo("Could not read a blob", {
                  repository,
                  sha,
                  errorTag: error._tag,
                }),
              ),
            );
          }),
        };
      }),
    ).pipe(Layer.provide(BlobCache.layer(options.directory, options.cacheBytes ?? CACHE_BYTES)));
}
