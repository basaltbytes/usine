import { SupervisorSource, SupervisorUnavailable } from "@usine/agents/supervisor";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { collectCommand } from "../child-command.ts";
import { keyedLockFor } from "../keyed-lock.ts";
import { directoryName } from "./names.ts";

/** Reads the exported tree of a repository at a revision, as a gzipped tar archive. */
export type ReadSourceArchive = (
  repository: RepositoryName,
  revision: CommitSha,
) => Stream.Stream<Uint8Array, { readonly message: string }>;

/**
 * The sources that a member's computer downloads from its instance, one tree per revision under
 * `root`. `hold` downloads a revision that isn't there yet, and keeps it until the scope closes. It
 * removes the repository's other revisions, except those that a turn holds. Make one per `root`.
 */
export const makeSourceDownloads = Effect.fn("SupervisorDownloads.make")(function* (
  root: string,
  read: ReadSourceArchive,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Turns of one repository take turns, since they share its trees.
  const locks = yield* keyedLockFor<RepositoryName>();
  /** The number of turns that hold each tree, by its directory. */
  const holds = new Map<string, number>();

  const unavailable =
    (repository: RepositoryName, action: string) => (error: { readonly message: string }) =>
      SupervisorUnavailable.make({
        message: `Can't ${action} the source of ${repository}: ${error.message}`,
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
    yield* Stream.run(read(repository, revision), fs.sink(archive)).pipe(
      Effect.mapError(unavailable(repository, "download")),
    );
    const { exitCode, stderr } = yield* collectCommand(
      spawner,
      "prepare",
      "tar",
      ["-xzf", archive, "-C", files],
      { extendEnv: true },
    ).pipe(Effect.mapError(unavailable(repository, "unpack")));
    if (exitCode !== 0) {
      const reason = stderr.trim().split("\n")[0] ?? "";
      return yield* unavailable(
        repository,
        "unpack",
      )({ message: `tar exited with code ${exitCode}${reason === "" ? "" : `: ${reason}`}` });
    }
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
        yield* fs.remove(tree, { recursive: true });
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
          yield* removeOthers(repository, revision, trees);
          holds.set(directory, (holds.get(directory) ?? 0) + 1);
        }),
      ),
      () =>
        Effect.sync(() => {
          const remaining = (holds.get(directory) ?? 1) - 1;
          if (remaining > 0) holds.set(directory, remaining);
          else holds.delete(directory);
        }),
      { interruptible: true },
    );
    return SupervisorSource.make({ repository, revision, directory });
  });

  return { hold };
});
