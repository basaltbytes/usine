import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { BlobSha, RepositoryName } from "@usine/core/repository";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { GitHubBlobs } from "../src/blobs/blobs.ts";
import { BlobCache } from "../src/blobs/cache.ts";
import { GitHubApp, InstallationToken, InstallationWide } from "../src/github-app.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const blob = (digit: string) => BlobSha.make(digit.repeat(40));

it.live("evicts the least recently read blobs beyond the budget and keeps the order on disk", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const cache = yield* Effect.provide(Effect.service(BlobCache), BlobCache.layer(directory, 25));
    yield* cache.put(repository, blob("a"), "a".repeat(10));
    yield* cache.put(repository, blob("b"), "b".repeat(10));
    // Reading `a` makes `b` the least recently read.
    const read = yield* cache.get(repository, blob("a"));
    assert.deepStrictEqual(read, Option.some("a".repeat(10)));
    yield* cache.put(repository, blob("c"), "c".repeat(10));
    const evicted = yield* cache.get(repository, blob("b"));
    const kept = yield* cache.get(repository, blob("a"));
    assert.isTrue(Option.isNone(evicted));
    assert.isTrue(Option.isSome(kept));
    // A text larger than the whole budget isn't cached.
    yield* cache.put(repository, blob("d"), "d".repeat(26));
    const oversized = yield* cache.get(repository, blob("d"));
    assert.isTrue(Option.isNone(oversized));

    // A new cache over the same directory finds the blobs, removes leftovers, and keeps the
    // order of reads: `c` was read before `a`.
    const folder = path.join(directory, "basaltbytes%2Fusine");
    yield* fs.writeFileString(path.join(folder, `${blob("e")}.tmp`), "partial");
    yield* fs.utimes(path.join(folder, blob("c")), 1_000, 1_000);
    const restarted = yield* Effect.provide(
      Effect.service(BlobCache),
      BlobCache.layer(directory, 25),
    );
    yield* restarted.put(repository, blob("f"), "f".repeat(10));
    const older = yield* restarted.get(repository, blob("c"));
    const newer = yield* restarted.get(repository, blob("a"));
    const files = yield* fs.readDirectory(folder);
    assert.isTrue(Option.isNone(older));
    assert.deepStrictEqual(newer, Option.some("a".repeat(10)));
    assert.deepStrictEqual([...files].sort(), [blob("a"), blob("f")]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps a repository name inside the cache directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const cache = yield* Effect.provide(Effect.service(BlobCache), BlobCache.layer(directory, 100));
    yield* cache.put(RepositoryName.make("../.."), blob("a"), "text");
    const folders = yield* fs.readDirectory(directory);
    assert.deepStrictEqual(folders, ["%2E%2E%2F%2E%2E"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("sends at most 4 blob requests at once and shares one request per blob", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const release = yield* Deferred.make<void>();
    const requests: Array<string> = [];
    let inFlight = 0;
    let most = 0;
    const blobs = yield* Effect.service(GitHubBlobs).pipe(
      Effect.provide(
        GitHubBlobs.layer({ directory }).pipe(
          Layer.provide(
            Layer.mock(GitHubApp)({
              installationToken: Effect.succeed(
                InstallationToken.make({
                  value: Redacted.make("blobs-token"),
                  expiresAt: DateTime.makeUnsafe("2026-12-31T00:00:00Z"),
                  scope: InstallationWide.make(),
                }),
              ),
            }),
          ),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.gen(function* () {
                  requests.push(request.url);
                  inFlight += 1;
                  most = Math.max(most, inFlight);
                  yield* Deferred.await(release);
                  inFlight -= 1;
                  return HttpClientResponse.fromWeb(request, new Response(request.url.slice(-1)));
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    const digits = ["1", "2", "3", "4", "5", "6"];
    const reads = yield* Effect.forEach([...digits, "1"], (digit) =>
      Effect.forkChild(blobs.read(repository, blob(digit))),
    );
    yield* Effect.sleep("50 millis");
    assert.strictEqual(most, 4);
    yield* Deferred.succeed(release, undefined);
    const texts = yield* Fiber.joinAll(reads);
    assert.deepStrictEqual(texts, [...digits, "1"]);
    assert.lengthOf(requests, 6);
    assert.strictEqual(most, 4);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
