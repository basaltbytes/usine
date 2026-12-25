import { LINK_MAX_DOWNLOADS } from "@usine/api/computer/link";
import { ComputerId } from "@usine/core/computer";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { computerKey, Computers } from "@usine/orchestrator/computers";
import { type Brand, Effect, Option, Schema, Stream } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { Authentication } from "../auth/authentication.ts";
import { linkAccess } from "./access.ts";

class ArchiveError extends Schema.TaggedError<
  ArchiveError,
  Brand.Brand<"@usine/server/computers/source/ArchiveError">
>("@usine/server/ArchiveError")("ArchiveError", { exitCode: Schema.Int }) {}

/** The files of `directory` as a gzipped tar archive, which fails if `tar` does. */
const archive = (directory: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const tar = yield* spawner.spawn(
        ChildProcess.make("tar", ["-czf", "-", "-C", directory, "."], {
          stdin: "ignore",
          stderr: "ignore",
        }),
      );
      const checked = Stream.fromEffectDrain(
        Effect.flatMap(tar.exitCode, (exitCode) =>
          Number(exitCode) === 0
            ? Effect.void
            : Effect.fail(ArchiveError.make({ exitCode: Number(exitCode) })),
        ),
      );
      return Stream.concat(tar.stdout, checked);
    }),
  );

const SourceParams = Schema.Struct({
  computer: ComputerId,
  owner: Schema.String,
  name: Schema.String,
  revision: CommitSha,
});
const decodeParams = Schema.decodeUnknownEffect(SourceParams);
const decodeRepository = Schema.decodeEffect(RepositoryName);

/** How many archives each computer downloads now. */
export type Downloads = Map<string, number>;

/**
 * Serves the exported source of a repository at a revision to the member's computer that runs an
 * open turn over it, and to no one else. `downloads` counts the archives that are on their way: a
 * computer that already downloads as many as it can gets a 429 answer.
 */
export const serveSource = Effect.fn("ComputerLink.source")(function* (
  authentication: Authentication["Service"],
  operation: string,
  downloads: Downloads,
) {
  const member = yield* linkAccess(authentication, operation);
  const missing = HttpServerResponse.text("No open turn on this computer reads this source.", {
    status: 404,
  });
  const requested = yield* Effect.option(
    Effect.gen(function* () {
      const params = yield* HttpRouter.params;
      const { computer, owner, name, revision } = yield* decodeParams(params);
      const repository = yield* decodeRepository(`${owner}/${name}`);
      return { computer, repository, revision };
    }),
  );
  const computers = yield* Effect.serviceOption(Computers);
  if (Option.isNone(requested) || Option.isNone(computers)) return missing;
  const { computer, repository, revision } = requested.value;
  yield* Effect.annotateCurrentSpan({ computer, repository, revision });
  const source = yield* computers.value.source(member.id, computer, repository, revision);
  if (Option.isNone(source)) {
    yield* Effect.logWarning("Refused a source that no open turn of the computer reads", {
      computer,
      repository,
      revision,
    });
    return missing;
  }
  const key = computerKey(member.id, computer);
  // The request's scope closes once the whole archive is sent.
  const admitted = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const running = downloads.get(key) ?? 0;
      if (running >= LINK_MAX_DOWNLOADS) return false;
      downloads.set(key, running + 1);
      return true;
    }),
    (counted) =>
      Effect.sync(() => {
        if (!counted) return;
        const left = (downloads.get(key) ?? 1) - 1;
        if (left > 0) downloads.set(key, left);
        else downloads.delete(key);
      }),
  );
  if (!admitted) {
    yield* Effect.logWarning("Refused a source beyond the computer's downloads", {
      computer,
      repository,
      revision,
      limit: LINK_MAX_DOWNLOADS,
    });
    return HttpServerResponse.text(
      `This computer already downloads ${LINK_MAX_DOWNLOADS} sources. Try again when one ends.`,
      { status: 429 },
    );
  }
  yield* Effect.logInfo("Sending a turn's source to a member's computer", {
    computer,
    repository,
    revision,
  });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return HttpServerResponse.stream(
    archive(source.value.directory).pipe(
      Stream.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Stream.tapError((error) =>
        Effect.logWarning("Could not send a turn's source", {
          repository,
          revision,
          errorTag: error._tag,
        }),
      ),
    ),
    { contentType: "application/gzip" },
  );
});
