import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { EnginePersistenceError } from "@usine/engine/engine";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { RunReader } from "@usine/engine/run-reader";
import { Effect, FileSystem, Layer, Option, Result } from "effect";
import { committedBeforeCrash, submission } from "../../../../packages/engine/test/support.ts";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { instanceFiles, ProcessId } from "../../src/instance/record.ts";
import { leaveUnfinished, readUnfinished } from "../../src/instance/unfinished.ts";

const pid = ProcessId.make(4242);
const worker = WorkerName.make("local");

const temporaryInstance = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const directory = InstanceDirectory.make(folder);
  const files = instanceFiles(directory);
  yield* fileSystem.makeDirectory(files.folder, { recursive: true });
  return { directory, files, fileSystem };
});

it.live("leaves the runs whose attempt is open once the server's work ended", () =>
  Effect.gen(function* () {
    const { directory, files, fileSystem } = yield* temporaryInstance;
    const open = RunId.make("open");
    const done = RunId.make("done");
    yield* fileSystem.writeFileString(files.unfinished, `{"pid":${pid},"runs":["stale"]}`);
    yield* Effect.gen(function* () {
      yield* leaveUnfinished(directory, pid);
      const running = yield* readUnfinished(files, pid);
      assert.isTrue(Option.isNone(running), "a count of an earlier stop is gone");
      yield* committedBeforeCrash(directory, (store) =>
        Effect.gen(function* () {
          yield* store.recordAndClaim(submission({ number: 1, item: "open" }), open);
          yield* store.beginAttempt(open, worker, "local", Option.none());
          yield* store.recordAndClaim(submission({ number: 2, item: "done" }), done);
          const started = yield* store.beginAttempt(done, worker, "local", Option.none());
          assert(started._tag === "AttemptStarted");
          yield* store.finishAttempt(
            started.execution.attempt,
            Result.succeed(StepResult.make({ message: "done", facts: [] })),
            "UnlessUnmatched",
            {
              picked: Option.none(),
              greenLabels: {
                inherited: [],
                inheritedMissing: Option.none(),
                loop: Option.none(),
              },
            },
          );
        }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(RunReader.layer.pipe(Layer.provide(localSqliteLayer(directory)))),
    );
    const left = yield* readUnfinished(files, pid);
    assert.deepStrictEqual(left, Option.some([open]));
    const other = yield* readUnfinished(files, ProcessId.make(4343));
    assert.isTrue(Option.isNone(other), "the count belongs to another process");
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.live("reads no count from a file with an unknown key", () =>
  Effect.gen(function* () {
    const { files, fileSystem } = yield* temporaryInstance;
    yield* fileSystem.writeFileString(files.unfinished, `{"pid":${pid},"runs":["open"]}`);
    const known = yield* readUnfinished(files, pid);
    assert.deepStrictEqual(known, Option.some([RunId.make("open")]));
    yield* fileSystem.writeFileString(
      files.unfinished,
      `{"pid":${pid},"runs":["open"],"stale":true}`,
    );
    const unknown = yield* readUnfinished(files, pid);
    assert.isTrue(Option.isNone(unknown));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("leaves no count when the store can't be read", () =>
  Effect.gen(function* () {
    const { directory, files } = yield* temporaryInstance;
    yield* leaveUnfinished(directory, pid).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mock(RunReader)({
          list: () => EnginePersistenceError.make({ operation: "list runs", cause: "locked" }),
        }),
      ),
    );
    const left = yield* readUnfinished(files, pid);
    assert.isTrue(Option.isNone(left), "an unknown count isn't zero");
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
