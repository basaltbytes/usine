import { createGunzip } from "node:zlib";
import { NodeStream } from "@effect/platform-node";
import { SupervisorSource, SupervisorUnavailable } from "@usine/agents/supervisor";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import { ByteSize, Deferred, Effect, FileSystem, Semaphore, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { collectCommand } from "../child-command.ts";
import { keyedLockFor } from "../keyed-lock.ts";
import { directoryName } from "./names.ts";

/** Reads the exported tree of a repository at a revision, as a gzipped tar archive. */
export type ReadSourceArchive = (
  repository: RepositoryName,
  revision: CommitSha,
) => Stream.Stream<Uint8Array, { readonly message: string }>;

/** What the downloads of one computer can take. */
export interface DownloadLimits {
  /** The size of one gzipped archive. */
  readonly archive: ByteSize.ByteSize;
  /** The size of one unpacked archive. */
  readonly tree: ByteSize.ByteSize;
  /** How many archives download at once. */
  readonly concurrency: number;
}

type Bytes = Stream.Stream<Uint8Array, { readonly message: string }>;

/**
 * Unpacks a gzipped `archive`, and fails when it isn't one. Zeros can follow the gzip data, as in an
 * archive from the tar of macOS; `DecompressionStream` refuses them.
 */
const gunzip = (archive: Bytes): Bytes =>
  NodeStream.pipeThroughDuplex(archive, {
    evaluate: () => createGunzip(),
    onError: () => ({ message: "the archive isn't complete gzip data" }),
  });

/** Passes `content` on, and fails before the first chunk that takes it beyond `limit`. */
const within = (content: Bytes, limit: ByteSize.ByteSize, name: string): Bytes =>
  Stream.suspend(() => {
    let bytes = 0;
    return Stream.mapEffect(content, (chunk) => {
      bytes += chunk.byteLength;
      return bytes > ByteSize.toBigInt(limit)
        ? Effect.fail({ message: `${name} is larger than ${ByteSize.format(limit)}` })
        : Effect.succeed(chunk);
    });
  });

/**
 * The sources that a member's computer downloads from its instance, one tree per revision under
 * `root`. `hold` downloads a revision that isn't there yet, and keeps it until the scope closes. That
 * revision becomes the repository's current one, whose tree stays. The trees of other revisions are
 * removed once no turn holds them, in the background when a turn's scope closes. An archive beyond
 * `limits` fails and leaves nothing. Make one per `root`.
 */
export const makeSourceDownloads = Effect.fn("SupervisorDownloads.make")(function* (
  root: string,
  read: ReadSourceArchive,
  limits: DownloadLimits,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Turns of one repository take turns, since they share its trees.
  const locks = yield* keyedLockFor<RepositoryName>();
  const slots = yield* Semaphore.make(limits.concurrency);
  /** The number of turns that hold each tree, by its directory. */
  const holds = new Map<string, number>();
  /** The revision of each repository that a turn asked for last. */
  const current = new Map<RepositoryName, CommitSha>();
  const scope = yield* Effect.scope;

  const unavailable =
    (repository: RepositoryName, action: string) => (error: { readonly message: string }) =>
      SupervisorUnavailable.make({
        message: `Can't ${action} the source of ${repository}: ${error.message}`,
      });

  /** Unpacks `archive` into `files`, and stops at the first byte beyond the limit. */
  const unpack = Effect.fn("SupervisorDownloads.unpack")(function* (
    repository: RepositoryName,
    archive: string,
    files: string,
  ) {
    const failed = yield* Deferred.make<never, SupervisorUnavailable>();
    const stop = (error: { readonly message: string }) =>
      Deferred.fail(failed, unavailable(repository, "unpack")(error));
    const { exitCode, stderr } = yield* collectCommand(
      spawner,
      "prepare",
      "tar",
      ["-xf", "-", "-C", files],
      {
        extendEnv: true,
        stdin: within(gunzip(fs.stream(archive)), limits.tree, "the unpacked source").pipe(
          Stream.tapError(stop),
          Stream.orDie,
        ),
      },
    ).pipe(
      Effect.mapError(unavailable(repository, "unpack")),
      // tar waits for the rest of an input that failed.
      Effect.raceFirst(Deferred.await(failed)),
    );
    if (yield* Deferred.isDone(failed)) return yield* Deferred.await(failed);
    if (exitCode === 0) return;
    const reason = stderr.trim().split("\n")[0] ?? "";
    return yield* unavailable(
      repository,
      "unpack",
    )({ message: `tar exited with code ${exitCode}${reason === "" ? "" : `: ${reason}`}` });
  });

  /** Downloads `revision` beside `tree` and publishes it there once it is complete. */
  const download = Effect.fn("SupervisorDownloads.download")(function* (
    repository: RepositoryName,
    revision: CommitSha,
    trees: string,
  ) {
    yield* Effect.annotateCurrentSpan({ repository, revision });
    const staging = yield* fs
      .makeTempDirectoryScoped({ directory: trees, prefix: `${revision}.downloading-` })
      .pipe(Effect.mapError(unavailable(repository, "store")));
    const archive = `${staging}/source.tar.gz`;
    const files = `${staging}/files`;
    yield* fs.makeDirectory(files).pipe(Effect.mapError(unavailable(repository, "store")));
    yield* within(read(repository, revision), limits.archive, "the archive").pipe(
      Stream.run(fs.sink(archive)),
      Effect.mapError(unavailable(repository, "download")),
      slots.withPermit,
    );
    yield* unpack(repository, archive, files);
    yield* fs
      .rename(files, `${trees}/${revision}`)
      .pipe(Effect.mapError(unavailable(repository, "store")));
    yield* Effect.logInfo("Downloaded a supervisor source from the instance", {
      repository,
      revision,
    });
  }, Effect.scoped);

  /** Removes the entries of `trees` that no turn holds, except `revision`. */
  const removeOthers = Effect.fn("SupervisorDownloads.removeOthers")(
    function* (repository: RepositoryName, revision: CommitSha, trees: string) {
      for (const entry of yield* fs.readDirectory(trees)) {
        const tree = `${trees}/${entry}`;
        if (entry === revision || (holds.get(tree) ?? 0) > 0) continue;
        // Half a tree would pass for a whole one at the next `hold`.
        yield* Effect.uninterruptible(fs.remove(tree, { recursive: true }));
        yield* Effect.logInfo("Removed an older supervisor source", { repository, tree: entry });
      }
    },
    (removal, repository) =>
      Effect.catch(removal, (error) =>
        Effect.logWarning("Could not remove older supervisor sources", {
          repository,
          message: error.message,
        }),
      ),
  );

  /** Removes the trees that a newer revision of `repository` replaced and that no turn holds. */
  const removeReplaced = Effect.fn("SupervisorDownloads.removeReplaced")(function* (
    repository: RepositoryName,
    trees: string,
  ) {
    yield* Effect.annotateCurrentSpan({ repository });
    const revision = current.get(repository);
    if (revision !== undefined) yield* removeOthers(repository, revision, trees);
  });

  const hold = Effect.fn("SupervisorDownloads.hold")(function* (
    repository: RepositoryName,
    revision: CommitSha,
  ) {
    yield* Effect.annotateCurrentSpan({ repository, revision });
    const trees = `${root}/${directoryName(repository)}`;
    const directory = `${trees}/${revision}`;
    yield* Effect.acquireRelease(
      locks.withLock(repository)(
        Effect.gen(function* () {
          yield* fs
            .makeDirectory(trees, { recursive: true })
            .pipe(Effect.mapError(unavailable(repository, "store")));
          const there = yield* fs
            .exists(directory)
            .pipe(Effect.mapError(unavailable(repository, "read")));
          if (!there) yield* download(repository, revision, trees);
          current.set(repository, revision);
          yield* removeOthers(repository, revision, trees);
          holds.set(directory, (holds.get(directory) ?? 0) + 1);
        }),
      ),
      () =>
        Effect.suspend(() => {
          const remaining = (holds.get(directory) ?? 1) - 1;
          if (remaining > 0) {
            holds.set(directory, remaining);
            return Effect.void;
          }
          holds.delete(directory);
          if (current.get(repository) === revision) return Effect.void;
          // The lock can be busy with another turn's download, which this turn's end doesn't wait for.
          return removeReplaced(repository, trees).pipe(
            locks.withLock(repository),
            Effect.forkIn(scope),
          );
        }),
      { interruptible: true },
    );
    return SupervisorSource.make({ repository, revision, directory });
  });

  return { hold };
});
