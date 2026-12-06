import { BlobSha, type RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import { Context, DateTime, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";

/** One blob file and its size in bytes. */
interface Entry {
  readonly bytes: number;
}

const isBlobSha = Schema.is(BlobSha);
const TEMPORARY = ".tmp";

// One directory segment per repository. Percent-encoding the dots keeps a name such as `..` from
// leaving the cache directory.
const repositorySegment = (repository: RepositoryName) =>
  encodeURIComponent(canonicalRepositoryName(repository)).replaceAll(".", "%2E");

/**
 * Returns a cache of blob texts in `directory/<repository>/<sha>`, within `budget` bytes. The
 * cache evicts the least recently read blobs first. A blob file's modification time records when
 * it was last read, so the order survives a restart. The first read or write indexes the
 * directory and removes leftover temporary files. A failed disk operation is logged and reads as
 * a miss.
 */
const make = Effect.fn("BlobCache.make")(function* (directory: string, budget: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Least recently read first: a Map iterates in insertion order.
  const entries = new Map<string, Entry>();
  let used = 0;

  const fileOf = (repository: RepositoryName, sha: BlobSha) =>
    path.join(directory, repositorySegment(repository), sha);

  const forget = (file: string) => {
    const entry = entries.get(file);
    if (entry === undefined) return;
    entries.delete(file);
    used -= entry.bytes;
  };

  const remove = (file: string) =>
    fs.remove(file, { force: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove a cached blob file", {
          file,
          message: error.message,
        }),
      ),
    );

  const evict = Effect.fn("BlobCache.evict")(function* () {
    const evicted: Array<string> = [];
    let freed = 0;
    for (const [file, entry] of entries) {
      if (used - freed <= budget) break;
      evicted.push(file);
      freed += entry.bytes;
    }
    for (const file of evicted) forget(file);
    yield* Effect.forEach(evicted, remove, { discard: true });
    if (evicted.length > 0)
      yield* Effect.logInfo("Evicted the least recently read blobs from the cache", {
        evicted: evicted.length,
        usedBytes: used,
        budgetBytes: budget,
      });
  });

  const index = Effect.fn("BlobCache.index")(function* () {
    yield* fs.makeDirectory(directory, { recursive: true });
    const found: Array<{ readonly file: string; readonly bytes: number; readonly read: number }> =
      [];
    for (const segment of yield* fs.readDirectory(directory)) {
      const folder = path.join(directory, segment);
      const info = yield* fs.stat(folder);
      if (info.type !== "Directory") continue;
      for (const name of yield* fs.readDirectory(folder)) {
        const file = path.join(folder, name);
        if (name.endsWith(TEMPORARY)) {
          yield* remove(file);
          continue;
        }
        if (!isBlobSha(name)) continue;
        const stat = yield* fs.stat(file);
        found.push({
          file,
          bytes: Number(stat.size),
          read: Option.match(stat.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
        });
      }
    }
    found.sort((left, right) => left.read - right.read);
    for (const { file, bytes } of found) {
      entries.set(file, { bytes });
      used += bytes;
    }
    yield* Effect.logInfo("Indexed the blob cache", {
      directory,
      blobs: entries.size,
      usedBytes: used,
      budgetBytes: budget,
    });
    yield* evict();
  });

  // Indexes once, on the first read or write; a failed index leaves the cache empty.
  const ready = yield* Effect.cached(
    index().pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not index the blob cache; it starts empty", {
          directory,
          message: error.message,
        }),
      ),
    ),
  );

  const get = Effect.fn("BlobCache.get")(function* (repository: RepositoryName, sha: BlobSha) {
    yield* ready;
    const file = fileOf(repository, sha);
    const entry = entries.get(file);
    if (entry === undefined) return Option.none<string>();
    entries.delete(file);
    entries.set(file, entry);
    const data = yield* fs.readFile(file).pipe(
      Effect.asSome,
      Effect.catch((error) =>
        Effect.logWarning("Could not read a cached blob; reading it from GitHub", {
          repository,
          sha,
          message: error.message,
        }).pipe(
          Effect.andThen(Effect.sync(() => forget(file))),
          Effect.as(Option.none<Uint8Array>()),
        ),
      ),
    );
    if (Option.isNone(data)) return Option.none<string>();
    // A number would read as seconds.
    const now = yield* DateTime.now.pipe(Effect.map(DateTime.toDateUtc));
    yield* fs.utimes(file, now, now).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not record the read time of a cached blob", {
          repository,
          sha,
          message: error.message,
        }),
      ),
    );
    // Keeps a byte order mark, as `GitHubBlobs` does when it decodes the blob from GitHub.
    return Option.some(new TextDecoder("utf-8", { ignoreBOM: true }).decode(data.value));
  });

  const put = Effect.fn("BlobCache.put")(function* (
    repository: RepositoryName,
    sha: BlobSha,
    text: string,
  ) {
    yield* ready;
    const data = new TextEncoder().encode(text);
    if (data.byteLength > budget) {
      yield* Effect.logInfo("A blob exceeds the blob cache budget and was not cached", {
        repository,
        sha,
        bytes: data.byteLength,
        budgetBytes: budget,
      });
      return;
    }
    const file = fileOf(repository, sha);
    const temporary = `${file}${TEMPORARY}`;
    const written = yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
      Effect.andThen(fs.writeFile(temporary, data)),
      Effect.andThen(fs.rename(temporary, file)),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not cache a blob", {
          repository,
          sha,
          message: error.message,
        }).pipe(Effect.andThen(remove(temporary)), Effect.as(false)),
      ),
    );
    if (!written) return;
    forget(file);
    entries.set(file, { bytes: data.byteLength });
    used += data.byteLength;
    yield* evict();
  });

  return { get, put };
});

/** The blob texts on disk, read and written by `GitHubBlobs`. */
export class BlobCache extends Context.Service<
  BlobCache,
  {
    /** Returns the cached text of `sha` in `repository`, or `None` when it isn't cached or can't be read. */
    readonly get: (
      repository: RepositoryName,
      sha: BlobSha,
    ) => Effect.Effect<Option.Option<string>>;
    /** Caches `text` as `sha` in `repository`; logs and skips a write that fails. */
    readonly put: (repository: RepositoryName, sha: BlobSha, text: string) => Effect.Effect<void>;
  }
>()("@usine/github/blobs/cache/BlobCache") {
  /** Keeps blobs in `directory`, within `budget` bytes. */
  static readonly layer = (directory: string, budget: number) =>
    Layer.effect(BlobCache, make(directory, budget));
}
