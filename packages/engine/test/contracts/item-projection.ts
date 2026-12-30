import { StreamName, PluginName } from "@usine/core/plugin";
import { assert, describe, it } from "@effect/vitest";
import { ItemKey, PullRequestNumber, sourceItemKey } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Option } from "effect";

import {
  ItemProjectionReader,
  ItemProjectionWriter,
} from "../../src/item-projection/item-projection.ts";
import { ItemContentHash, ItemProjection } from "../../src/item-projection/model.ts";
import { RunReader } from "../../src/run-reader/run-reader.ts";
import { type PersistenceAdapter, withPersistence } from "./adapter.ts";

export const itemProjectionContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} Item projections contract`, () => {
    it.live("stores the latest polled Item without invalidating unchanged operator reads", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const repository = RepositoryName.make("basaltbytes/usine");
        const item = ItemProjection.make({
          itemKey: ItemKey.make("github:basaltbytes/usine:33"),
          repository: Option.some(repository),
          source: PluginName.make("github"),
          stream: StreamName.make("github.issue"),
          ordinal: PullRequestNumber.make(33),
          contentHash: ItemContentHash.make("content-1"),
          payload: { number: 33, title: "Board lanes" },
        });

        yield* Effect.gen(function* () {
          const reader = yield* ItemProjectionReader;
          const writer = yield* ItemProjectionWriter;
          const runs = yield* RunReader;
          const snapshot = yield* reader.get(item.itemKey);
          assert.deepStrictEqual(snapshot, Option.none());
          const before = yield* runs.revision;
          assert(Option.isSome(before));

          const currentChanged = yield* writer.upsert(item);
          assert.strictEqual(currentChanged, true);
          const currentSnapshot = yield* reader.get(item.itemKey);
          assert.deepStrictEqual(currentSnapshot, Option.some(item));
          const changed = yield* runs.revision;
          assert(Option.isSome(changed));
          assert.strictEqual(changed.value, before.value + 1);
          const entries = yield* reader.list(repository, { limit: 10 });
          assert.deepStrictEqual(entries, [item]);

          const nextChanged = yield* writer.upsert(item);
          assert.strictEqual(nextChanged, false);
          const currentRevision = yield* runs.revision;
          assert.deepStrictEqual(currentRevision, changed);

          // A source can learn a value that it leaves out of the hash, such as a review's URL.
          const refreshed = ItemProjection.make({
            ...item,
            payload: { ...item.payload, reviewUrl: "https://github.com/basaltbytes/usine/pull/33" },
          });
          const refreshedChanged = yield* writer.upsert(refreshed);
          assert.strictEqual(refreshedChanged, true);
          const refreshedSnapshot = yield* reader.get(item.itemKey);
          assert.deepStrictEqual(refreshedSnapshot, Option.some(refreshed));

          // A source can change how it hashes the same payload.
          const rehashed = ItemProjection.make({
            ...refreshed,
            contentHash: ItemContentHash.make("content-2"),
          });
          const beforeRehash = yield* runs.revision;
          assert(Option.isSome(beforeRehash));
          const rehashedChanged = yield* writer.upsert(rehashed);
          assert.strictEqual(rehashedChanged, true);
          const rehashedSnapshot = yield* reader.get(item.itemKey);
          assert.deepStrictEqual(rehashedSnapshot, Option.some(rehashed));
          const afterRehash = yield* runs.revision;
          assert.deepStrictEqual(afterRehash, Option.some(beforeRehash.value + 1));
        }).pipe(Effect.provide(fixture.open));
      }).pipe(Effect.scoped),
    );
    it.live("records an Item GitHub no longer has as gone until a poll observes it again", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const repository = RepositoryName.make("basaltbytes/usine");
        const item = ItemProjection.make({
          itemKey: ItemKey.make("github:basaltbytes/usine:28"),
          repository: Option.some(repository),
          source: PluginName.make("github"),
          stream: StreamName.make("github.pr"),
          ordinal: PullRequestNumber.make(28),
          contentHash: ItemContentHash.make("content-28"),
          payload: { number: 28, state: "OPEN" },
        });
        const goneAt = DateTime.makeUnsafe("2026-10-19T12:00:00Z");

        yield* Effect.gen(function* () {
          const reader = yield* ItemProjectionReader;
          const writer = yield* ItemProjectionWriter;
          const runs = yield* RunReader;
          const changed = yield* writer.markGone(item.itemKey, goneAt);
          assert.strictEqual(changed, false);
          yield* writer.upsert(item);
          const before = yield* runs.revision;

          const currentChanged = yield* writer.markGone(item.itemKey, goneAt);
          assert.strictEqual(currentChanged, true);
          const gone = ItemProjection.make({ ...item, goneAt: Option.some(goneAt) });
          const entries = yield* reader.list(repository, { limit: 10 });
          assert.deepStrictEqual(entries, [gone]);
          assert(Option.isSome(before));
          const currentRevision = yield* runs.revision;
          assert.deepStrictEqual(currentRevision, Option.some(before.value + 1));
          const nextChanged = yield* writer.markGone(
            item.itemKey,
            DateTime.makeUnsafe("2026-10-19T13:00:00Z"),
          );
          assert.strictEqual(nextChanged, false);
          const currentEntries = yield* reader.list(repository, { limit: 10 });
          assert.deepStrictEqual(currentEntries, [gone]);

          // The same content observed again means GitHub has the Item after all.
          const updatedChanged = yield* writer.upsert(item);
          assert.strictEqual(updatedChanged, true);
          const nextEntries = yield* reader.list(repository, { limit: 10 });
          assert.deepStrictEqual(nextEntries, [item]);
        }).pipe(Effect.provide(fixture.open));
      }).pipe(Effect.scoped),
    );
    it.live("limits each source to its own newest projections in a shared repository", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const reader = yield* ItemProjectionReader;
          const writer = yield* ItemProjectionWriter;
          const repository = RepositoryName.make("acme/demo");
          const github = PluginName.make("github");
          const alerts = PluginName.make("alerts");
          const projection = (source: PluginName, ordinal: number) =>
            ItemProjection.make({
              itemKey: sourceItemKey(source, [repository, ordinal]),
              repository: Option.some(repository),
              source,
              stream: StreamName.make(`${source}.issue`),
              ordinal,
              contentHash: ItemContentHash.make(String(ordinal)),
              payload: {},
            });
          const newest = projection(github, 12);
          const alert = projection(alerts, 1765357200);
          for (const item of [alert, newest, projection(github, 11)]) yield* writer.upsert(item);
          const all = yield* reader.list(repository, { limit: 1 });
          const filtered = yield* reader.list(repository, { source: github, limit: 1 });
          assert.deepStrictEqual(all, [alert]);
          assert.deepStrictEqual(filtered, [newest]);
        }),
      ),
    );
    it.live("lists the open issues of one repository that are not marked gone", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const repository = RepositoryName.make("basaltbytes/usine");
        const projection = (
          source: "github.issue" | "github.pr",
          number: number,
          state: string,
          owner: RepositoryName = repository,
        ) =>
          ItemProjection.make({
            itemKey: ItemKey.make(`github:${owner}:${number}`),
            repository: Option.some(owner),
            source: PluginName.make("github"),
            stream: StreamName.make(source),
            ordinal: PullRequestNumber.make(number),
            contentHash: ItemContentHash.make(`content-${number}`),
            settledAt: state === "OPEN" ? Option.none() : Option.some(DateTime.makeUnsafe(0)),
            payload: { number, state },
          });

        yield* Effect.gen(function* () {
          const reader = yield* ItemProjectionReader;
          const writer = yield* ItemProjectionWriter;
          for (const stored of [
            projection("github.issue", 28, "OPEN"),
            projection("github.issue", 12, "OPEN"),
            projection("github.issue", 29, "CLOSED"),
            projection("github.pr", 30, "OPEN"),
            projection("github.issue", 31, "OPEN"),
            projection("github.issue", 32, "OPEN", RepositoryName.make("basaltbytes/other")),
          ]) {
            yield* writer.upsert(stored);
          }
          yield* writer.markGone(
            ItemKey.make(`github:${repository}:31`),
            DateTime.makeUnsafe("2026-10-20T12:00:00Z"),
          );
          const unsettledIssues = yield* reader.unsettled(
            PluginName.make("github"),
            StreamName.make("github.issue"),
            Option.some(repository),
          );
          assert.deepStrictEqual(unsettledIssues, [
            {
              itemKey: ItemKey.make(`github:${repository}:12`),
              payload: { number: 12, state: "OPEN" },
            },
            {
              itemKey: ItemKey.make(`github:${repository}:28`),
              payload: { number: 28, state: "OPEN" },
            },
          ]);
        }).pipe(Effect.provide(fixture.open));
      }).pipe(Effect.scoped),
    );
  });
};
