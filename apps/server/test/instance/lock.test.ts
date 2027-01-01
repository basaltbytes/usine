import { jsonKey } from "@usine/core/json-key";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  // @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixtures need synchronous file operations.
} from "node:fs";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import {
  DateTime,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Schema,
  Scope,
} from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, assert, describe, it } from "@effect/vitest";
import { Port } from "../../src/cli.ts";
import {
  InstanceInUseError,
  InstanceLockError,
  holdInstance,
  lockHeld,
} from "../../src/instance/lock.ts";
import {
  InstanceLaunch,
  InstanceRecord,
  InstanceRecordError,
  ProcessId,
  instanceFiles,
  readRecord,
} from "../../src/instance/record.ts";
import { instanceListener, startupListener } from "../../src/listener.ts";

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const instanceFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "usine-lock-"));
  folders.push(folder);
  return InstanceDirectory.make(folder);
};

const record = InstanceRecord.make({
  pid: ProcessId.make(process.pid),
  version: "1.2.3",
  startedAt: DateTime.makeUnsafe("2026-10-25T16:00:00.000Z"),
  launch: InstanceLaunch.make({
    node: process.execPath,
    nodeOptions: ["--enable-source-maps"],
    script: "/opt/usine/dist/main.js",
    port: Port.make(8111),
    logLevel: "Info",
    allowVolatileInstance: false,
  }),
});

describe("instance lock", () => {
  it.live(
    "refuses a second holder, names the first one's pid, and frees the folder on release",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const files = instanceFiles(directory);
        yield* Effect.gen(function* () {
          const locked = yield* lockHeld(files);
          assert.isFalse(locked);
          assert.isFalse(existsSync(files.lock), "probing creates no lock file");
          const first = yield* Scope.make();
          yield* holdInstance(directory, record).pipe(Scope.provide(first));
          const currentLocked = yield* lockHeld(files);
          assert.isTrue(currentLocked);
          assert.strictEqual(readFileSync(files.pid, "utf8").trim(), String(process.pid));
          const instanceRecord = yield* readRecord(files);
          assert.deepStrictEqual(instanceRecord, Option.some(record));
          const refused = yield* holdInstance(directory, record).pipe(Effect.scoped, Effect.flip);
          const matchesRefused = Schema.is(InstanceInUseError)(refused);
          assert(matchesRefused);
          assert.deepStrictEqual(refused.holder, Option.some(process.pid));
          yield* Scope.close(first, Exit.void);
          const nextLocked = yield* lockHeld(files);
          assert.isFalse(nextLocked);
          assert.isFalse(existsSync(files.pid), "release removes the pid file");
          assert.isFalse(existsSync(files.record), "release removes the record");
          yield* holdInstance(directory, record).pipe(Effect.scoped);
        }).pipe(Effect.provide(NodeServices.layer));
      }),
  );

  it.live.each([
    { what: "removes both files", pidStays: false },
    { what: "can't remove the PID file", pidStays: true },
  ])("shows its record for as long as its PID file when it $what on release", ({ pidStays }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const files = instanceFiles(directory);
      const fileSystem = yield* FileSystem.FileSystem;
      const seen: Array<{ readonly pid: boolean; readonly record: boolean }> = [];
      const observed = <A, E>(change: Effect.Effect<A, E>) =>
        Effect.tap(change, () =>
          Effect.sync(() =>
            seen.push({ pid: existsSync(files.pid), record: existsSync(files.record) }),
          ),
        );
      const observedFiles = FileSystem.make({
        ...fileSystem,
        writeFile: (...args) => observed(fileSystem.writeFile(...args)),
        rename: (...args) => observed(fileSystem.rename(...args)),
        remove: (path, options) =>
          pidStays && path === files.pid
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: path,
                }),
              )
            : observed(fileSystem.remove(path, options)),
      });
      yield* holdInstance(directory, record).pipe(
        Effect.scoped,
        Effect.provideService(FileSystem.FileSystem, observedFiles),
      );

      assert.deepInclude(seen, { pid: true, record: true });
      assert.notDeepInclude(seen, { pid: true, record: false });
      assert.strictEqual(existsSync(files.pid), pidStays);
      assert.strictEqual(existsSync(files.record), pidStays);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the time of a signal that arrives before the instance answers", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const { markAnswering } = yield* holdInstance(
        directory,
        InstanceRecord.make({ ...record, answering: false }),
      );
      // Runs only the listener of the instance: the signal itself would end the test process.
      process.listeners("SIGTERM")[0]?.("SIGTERM");
      yield* markAnswering();
      const written = yield* readRecord(instanceFiles(directory));
      assert(Option.isSome(written));
      assert.isTrue(written.value.answering);
      assert.isDefined(written.value.stoppingSince);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "answers only once its record says so, and then needs no other write",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const files = instanceFiles(directory);
        const { markAnswering } = yield* holdInstance(
          directory,
          InstanceRecord.make({ ...record, answering: false }),
        );
        const startup = yield* startupListener(record.version);
        const listener = instanceListener(startup, markAnswering());
        const client = yield* HttpClient.HttpClient;
        const versionStatus = Effect.map(client.get("/api/version"), ({ status }) => status);
        // A folder where the process stages the record fails each write.
        const obstruction = `${files.record}.${record.pid}`;
        mkdirSync(obstruction);
        const starting = yield* Effect.forkChild(listener.started);
        for (let retry = 0; retry < 5; retry++) {
          const waiting = yield* versionStatus;
          assert.strictEqual(waiting, 503);
          assert.isUndefined(starting.pollUnsafe(), `ended before retry ${retry + 1}`);
          if (retry < 4) yield* TestClock.adjust("100 millis");
        }
        rmdirSync(obstruction);
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(starting);
        const answered = yield* versionStatus;
        assert.strictEqual(answered, 200);
        const written = yield* readRecord(files);
        assert.isTrue(Option.getOrThrow(written).answering);

        // The runtime runs `started` again after setup mode, and when it serves its routes.
        mkdirSync(obstruction);
        const again = yield* Effect.forkChild(listener.started);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(again);
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeHttpServer.layerTest.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
    { tags: ["timing"] },
  );

  it.live.each([
    {
      what: "folder it cannot create",
      block: (directory: string) => writeFileSync(join(directory, ".usine"), "not a folder"),
    },
    {
      what: "lock file it cannot open",
      block: (directory: string) =>
        mkdirSync(instanceFiles(InstanceDirectory.make(directory)).lock, { recursive: true }),
    },
  ])("reports a $what apart from a lock that another process holds", ({ block }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      block(directory);
      const refused = yield* holdInstance(directory, record).pipe(
        Effect.scoped,
        Effect.flip,
        Effect.provide(NodeServices.layer),
      );
      const matchesRefused = Schema.is(InstanceLockError)(refused);
      assert(matchesRefused);
    }),
  );

  it.live("rejects an instance record that does not decode", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const files = instanceFiles(directory);
      yield* Effect.gen(function* () {
        yield* holdInstance(directory, record);
        const json1 = jsonKey({
          pid: "not a pid",
        });
        writeFileSync(files.record, json1);
        const error = yield* readRecord(files).pipe(Effect.flip);
        assert.instanceOf(error, InstanceRecordError);
        assert.strictEqual(error.path, files.record);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    }),
  );
});
