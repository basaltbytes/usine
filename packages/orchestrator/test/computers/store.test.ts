import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { GitHubUserId } from "@usine/core/access";
import { Harness, ModelId } from "@usine/core/agent/brain";
import {
  ComputerId,
  ComputerName,
  HarnessReport,
  OfferedModel,
  SignInLabel,
} from "@usine/core/computer";
import { DateTime, Effect, FileSystem, Layer, Option, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { memoryComputerStoreLayer } from "../../src/computers/memory.ts";
import { sqliteComputerStoreLayer } from "../../src/computers/sqlite.ts";
import { ComputerStore } from "../../src/computers/store.ts";

const ada = GitHubUserId.make(7);
const grace = GitHubUserId.make(8);
const laptop = ComputerId.make("laptop");
const desk = ComputerId.make("desk");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 24, 9, minute));
const report = (signIn: string) =>
  HarnessReport.make({
    harness: Harness.make("claude"),
    found: true,
    version: Option.some("2.4.0"),
    minimumVersion: "2.1.0",
    meetsMinimum: true,
    signedIn: true,
    signIn: Option.some(SignInLabel.make(signIn)),
    problem: Option.none(),
    models: [OfferedModel.make({ id: ModelId.make("claude-opus-5-6"), label: "Opus 5.6" })],
  });
const sighting = (member: GitHubUserId, name: string, minute: number, signIn = "Claude Max") => ({
  member,
  id: laptop,
  name: ComputerName.make(name),
  harnesses: [report(signIn)],
  at: at(minute),
});

const contract = (
  name: string,
  /** Opens the same store in a fresh scope, preserving committed records. */
  fixture: Effect.Effect<Layer.Layer<ComputerStore>, never, Scope.Scope>,
) =>
  describe(`ComputerStore: ${name}`, () => {
    it.effect("keeps a member's name for a computer that reports again under its host name", () =>
      Effect.gen(function* () {
        const open = yield* fixture;
        yield* Effect.gen(function* () {
          const store = yield* ComputerStore;
          yield* store.see(sighting(ada, "ada-mbp.local", 1));
          const renamed = yield* store.rename(ada, laptop, ComputerName.make("Studio"));
          assert.strictEqual(Option.getOrThrow(renamed).name, "Studio");
        }).pipe(Effect.provide(open));
        yield* Effect.gen(function* () {
          const store = yield* ComputerStore;
          const again = yield* store.see(sighting(ada, "ada-mbp.local", 2, "Claude Pro"));
          assert.strictEqual(again.name, "Studio");
          const stored = yield* store.get(ada, laptop);
          assert.deepStrictEqual(stored, Option.some(again));
          assert.deepStrictEqual(again.lastSeen, at(2));
          assert.deepStrictEqual(again.harnesses, [report("Claude Pro")]);
        }).pipe(Effect.provide(open));
      }).pipe(Effect.scoped),
    );

    it.effect("keeps two members' computers with the same ID apart", () =>
      Effect.gen(function* () {
        const open = yield* fixture;
        yield* Effect.gen(function* () {
          const store = yield* ComputerStore;
          yield* store.see(sighting(ada, "ada-laptop", 1));
          yield* store.see(sighting(grace, "grace-laptop", 1));
          yield* store.rename(ada, laptop, ComputerName.make("Studio"));
          const removed = yield* store.remove(ada, laptop);
          assert.isTrue(removed);
          const missing = yield* store.rename(ada, laptop, ComputerName.make("Gone"));
          assert.deepStrictEqual(missing, Option.none());
          const again = yield* store.remove(ada, laptop);
          assert.isFalse(again);
          const [adas, graces] = yield* Effect.all([store.list(ada), store.list(grace)]);
          assert.deepStrictEqual(adas, []);
          assert.deepStrictEqual(
            graces.map((computer) => computer.name),
            ["grace-laptop"],
          );
        }).pipe(Effect.provide(open));
      }).pipe(Effect.scoped),
    );

    // Catches a removal that is remembered by member or by ID alone, which lets another removed
    // computer return or refuses one that is still registered.
    it.effect("remembers each removed computer by its member and its ID", () =>
      Effect.gen(function* () {
        const open = yield* fixture;
        yield* Effect.gen(function* () {
          const store = yield* ComputerStore;
          yield* store.see(sighting(ada, "ada-laptop", 1));
          yield* store.see({ ...sighting(ada, "ada-desk", 1), id: desk });
          yield* store.see(sighting(grace, "grace-laptop", 1));
        }).pipe(Effect.provide(open));
        const removals = [
          { member: ada, id: laptop, remembered: [true, false, false] },
          { member: ada, id: desk, remembered: [true, true, false] },
          { member: grace, id: laptop, remembered: [true, true, true] },
        ];
        for (const { member, id, remembered } of removals) {
          yield* Effect.gen(function* () {
            const store = yield* ComputerStore;
            const removed = yield* store.remove(member, id);
            assert.isTrue(removed, `member ${member} had ${id}`);
          }).pipe(Effect.provide(open));
          yield* Effect.gen(function* () {
            const store = yield* ComputerStore;
            const states = yield* Effect.all([
              store.isRemoved(ada, laptop),
              store.isRemoved(ada, desk),
              store.isRemoved(grace, laptop),
            ]);
            assert.deepStrictEqual(states, remembered, `after member ${member} removed ${id}`);
          }).pipe(Effect.provide(open));
        }
      }).pipe(Effect.scoped),
    );
  });

contract(
  "memory",
  Layer.build(memoryComputerStoreLayer).pipe(
    Effect.map((context) => Layer.succeedContext(context)),
  ),
);
/** Opens a store on one temporary SQLite file, with the client that the store writes through. */
const sqliteFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-computer-contract-",
  });
  return Layer.fresh(
    sqliteComputerStoreLayer.pipe(
      Layer.provideMerge(SqliteClient.layer({ filename: `${directory}/runtime.sqlite` })),
      Layer.orDie,
    ),
  );
}).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

contract("sqlite", sqliteFixture);

describe("ComputerStore: sqlite failures", () => {
  // Catches a removal that deletes the computer without remembering its ID, which lets it return.
  it.effect("keeps a computer whose removal can't be recorded, so that a retry removes it", () =>
    Effect.gen(function* () {
      const open = yield* sqliteFixture;
      yield* Effect.gen(function* () {
        const store = yield* ComputerStore;
        const sql = yield* SqlClient.SqlClient;
        yield* store.see(sighting(ada, "ada-laptop", 1));
        yield* sql`CREATE TRIGGER fail_removal BEFORE INSERT ON usine_removed_computers BEGIN SELECT RAISE(ABORT, 'no room'); END`;
        const failed = yield* store.remove(ada, laptop).pipe(Effect.flip);
        assert.strictEqual(failed._tag, "ComputerStoreError");
      }).pipe(Effect.provide(open));
      yield* Effect.gen(function* () {
        const store = yield* ComputerStore;
        const sql = yield* SqlClient.SqlClient;
        const kept = yield* store.list(ada);
        assert.deepStrictEqual(
          kept.map((computer) => computer.name),
          ["ada-laptop"],
        );
        const recorded = yield* store.isRemoved(ada, laptop);
        assert.isFalse(recorded);
        yield* sql`DROP TRIGGER fail_removal`;
        const retried = yield* store.remove(ada, laptop);
        assert.isTrue(retried, "the retry finds the computer");
        const remembered = yield* store.isRemoved(ada, laptop);
        assert.isTrue(remembered);
      }).pipe(Effect.provide(open));
    }).pipe(Effect.scoped),
  );
});
