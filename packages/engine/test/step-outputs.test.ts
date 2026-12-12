import { TestClock } from "effect/testing";
import { jsonKey } from "@usine/core/json-key";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { gunzipSync } from "node:zlib";
import { AttemptId } from "@usine/core/attempt";
import { ItemKey } from "@usine/core/item";
import { RepositoryName, CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import {
  StepOutput,
  StepOutputName,
  StepOutputType,
  StepOutputSha256,
} from "@usine/core/step/output";
import { DateTime, Effect, Layer, Option, Ref, Context, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { memoryStepOutputLayer } from "../src/step-outputs/memory.ts";
import { sqliteStepOutputLayer } from "../src/step-outputs/sqlite.ts";
import {
  StepOutputContext,
  StepOutputPrunedError,
  StepOutputStore,
} from "../src/step-outputs/store.ts";

const context = StepOutputContext.make({
  attemptId: AttemptId.make("attempt-1"),
  runId: RunId.make("run-1"),
  stepName: StepName.make("execute"),
  repository: RepositoryName.make("acme/demo"),
  itemKey: ItemKey.make(jsonKey(["acme/demo", 42])),
});
const output = StepOutput.make({
  name: StepOutputName.make("walkthrough"),
  type: StepOutputType.make("balade.walkthrough"),
  commit: Option.some(CommitSha.make("a".repeat(40))),
  content: { sections: ["one", "two"] },
  size: 26,
  sha256: StepOutputSha256.make("b".repeat(64)),
});

/** The fields of a polled Item payload that tell whether and when it closed. */
interface ItemState {
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly updatedAt: string;
  readonly closedAt?: string;
  readonly mergedAt?: string;
}

const itemKey = (repository: string, itemNumber: number) =>
  ItemKey.make(jsonKey([repository.toLowerCase(), itemNumber]));

const memory = Effect.gen(function* () {
  const succeeded = yield* Ref.make<ReadonlySet<AttemptId>>(new Set());
  const items = yield* Ref.make<ReadonlyMap<string, ItemState>>(new Map());
  const services = yield* Layer.build(
    memoryStepOutputLayer(
      (id) => Ref.get(succeeded).pipe(Effect.map((ids) => ids.has(id))),
      (key) =>
        Ref.get(items).pipe(
          Effect.map((current) =>
            Option.fromUndefinedOr(current.get(key)).pipe(
              Option.filter(({ state }) => state !== "OPEN"),
              Option.map(({ mergedAt, closedAt, updatedAt }) =>
                DateTime.makeUnsafe(mergedAt ?? closedAt ?? updatedAt),
              ),
            ),
          ),
        ),
    ),
  );
  return {
    store: Context.get(services, StepOutputStore),
    project: (repository: string, itemNumber: number, item: ItemState) =>
      Ref.update(items, (current) => new Map(current).set(itemKey(repository, itemNumber), item)),
    outcome: (attemptId: AttemptId, status: string) =>
      Ref.update(succeeded, (ids) =>
        status === "Succeeded"
          ? new Set([...ids, attemptId])
          : new Set([...ids].filter((id) => id !== attemptId)),
      ),
  };
});
const sqlite = Effect.gen(function* () {
  const services = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
  const sql = Context.get(services, SqlClient.SqlClient);
  yield* sql`CREATE TABLE usine_attempts (attempt_id TEXT PRIMARY KEY, outcome_json TEXT)`;
  yield* sql`CREATE TABLE usine_item_projections (
    item_key TEXT PRIMARY KEY, settled_at TEXT
  )`;
  const outputs = yield* Layer.build(
    sqliteStepOutputLayer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient)(sql))),
  );
  return {
    store: Context.get(outputs, StepOutputStore),
    project: (repository: string, itemNumber: number, item: ItemState) =>
      sql`INSERT OR REPLACE INTO usine_item_projections (item_key, settled_at) VALUES (${itemKey(repository, itemNumber)}, ${item.state === "OPEN" ? null : (item.mergedAt ?? item.closedAt ?? item.updatedAt)})`.pipe(
        Effect.asVoid,
      ),
    outcome: (attemptId: AttemptId, status: string) =>
      sql`INSERT INTO usine_attempts (attempt_id, outcome_json) VALUES (${attemptId}, ${jsonKey({ _tag: status })}) ON CONFLICT(attempt_id) DO UPDATE SET outcome_json = excluded.outcome_json`.pipe(
        Effect.asVoid,
      ),
  };
});

for (const [name, fixture] of [
  ["memory", memory],
  ["sqlite", sqlite],
] as const) {
  describe(`StepOutputStore (${name})`, () => {
    it.effect("rewrites output keys once and exposes refs and bodies only after success", () =>
      Effect.gen(function* () {
        const { store, outcome } = yield* fixture;
        yield* store.write(context, [output]);
        for (const status of ["Running", "Failed", "Canceled", "AwaitingCi", "HandedOff"]) {
          yield* outcome(context.attemptId, status);
          const hiddenRefs = yield* store.list(itemKey(context.repository, 42), Option.none());
          expect(hiddenRefs).toEqual([]);
          const hiddenBody = yield* store.read(context.attemptId, output.name);
          expect(hiddenBody).toEqual(Option.none());
          const hiddenCompressed = yield* store.readCompressed(context.attemptId, output.name);
          expect(hiddenCompressed).toEqual(Option.none());
        }
        yield* outcome(context.attemptId, "Succeeded");
        const original = yield* store.list(itemKey(context.repository, 42), Option.none());
        yield* TestClock.adjust("1 second");
        yield* store.write(context, [output, output]);
        const rewritten = yield* store.list(
          itemKey(RepositoryName.make("ACME/demo"), 42),
          Option.some(output.type),
        );
        expect(rewritten).toEqual(original);
        expect(original).toHaveLength(1);
        expect(original[0]).not.toHaveProperty("content");
        const body = yield* store.read(context.attemptId, output.name);
        expect(body).toEqual(Option.some(output));
        const compressed = yield* store.readCompressed(context.attemptId, output.name);
        assert(Option.isSome(compressed));
        expect(compressed.value.output).toEqual(original[0]);
        const content = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
          gunzipSync(compressed.value.gzip).toString("utf8"),
        );
        expect(content).toEqual(output.content);
        const otherItem = yield* store.list(itemKey(context.repository, 43), Option.none());
        expect(otherItem).toEqual([]);
        const otherType = yield* store.list(
          itemKey(context.repository, 42),
          Option.some(StepOutputType.make("other.type")),
        );
        expect(otherType).toEqual([]);
        const other = StepOutput.make({
          ...output,
          name: StepOutputName.make("second"),
          commit: Option.none(),
          type: StepOutputType.make("other.type"),
          content: [null, "multiline\ncontent"],
        });
        yield* store.write(context, [other]);
        const secondBody = yield* store.read(context.attemptId, other.name);
        expect(secondBody).toEqual(Option.some(other));
        const allRefs = yield* store.list(itemKey(context.repository, 42), Option.none());
        expect(allRefs).toHaveLength(2);
        const ordered = ["A", "a", "\ue000", "\u{10000}"];
        for (const suffix of [...ordered].reverse()) {
          const attemptId = AttemptId.make(`attempt-${suffix}`);
          yield* outcome(attemptId, "Succeeded");
          yield* store.write(StepOutputContext.make({ ...context, attemptId }), [
            StepOutput.make({ ...output, name: StepOutputName.make("a_2") }),
            StepOutput.make({ ...output, name: StepOutputName.make("a-2") }),
          ]);
        }
        const sorted = yield* store.list(itemKey(context.repository, 42), Option.none());
        expect(sorted.map((ref) => [ref.attemptId, ref.name])).toEqual([
          [context.attemptId, "second"],
          [context.attemptId, "walkthrough"],
          ...ordered.flatMap((suffix) => [
            [`attempt-${suffix}`, "a-2"],
            [`attempt-${suffix}`, "a_2"],
          ]),
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("prunes only the bodies of items closed before the cutoff and keeps their rows", () =>
      Effect.gen(function* () {
        const { store, outcome, project } = yield* fixture;
        const closedBefore = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
        const earlier = "2026-11-20T10:00:00Z";
        const later = "2026-12-03T10:00:00Z";
        const at = (itemNumber: number, attempt = `attempt-${itemNumber}`) =>
          StepOutputContext.make({
            ...context,
            attemptId: AttemptId.make(attempt),
            itemKey: itemKey(context.repository, itemNumber),
          });
        // 42: an issue closed before the cutoff, with a succeeded and a failed attempt.
        yield* project("Acme/Demo", 42, { state: "CLOSED", updatedAt: later, closedAt: earlier });
        // 43: a pull request merged after the cutoff.
        yield* project("acme/demo", 43, { state: "MERGED", updatedAt: later, mergedAt: later });
        // 44: an open issue that was updated long ago.
        yield* project("acme/demo", 44, { state: "OPEN", updatedAt: earlier });
        // Another repository's 44 closed before the cutoff, which leaves acme/demo#44 open.
        yield* project("other/repo", 44, {
          state: "CLOSED",
          updatedAt: earlier,
          closedAt: earlier,
        });
        // 45: a pull request closed without merging, last updated before the cutoff.
        yield* project("acme/demo", 45, { state: "CLOSED", updatedAt: earlier });
        // 46: a pull request merged before the cutoff but updated after it.
        yield* project("acme/demo", 46, { state: "MERGED", updatedAt: later, mergedAt: earlier });
        // 47 has no projection, and the schedule Run has no item.
        const contexts = [
          at(42),
          at(42, "attempt-42-failed"),
          at(43),
          at(44),
          at(45),
          at(46),
          at(47),
          StepOutputContext.make({
            ...context,
            attemptId: AttemptId.make("attempt-schedule"),
            itemKey: ItemKey.make("schedule"),
          }),
        ];
        for (const stored of contexts) {
          yield* store.write(stored, [output]);
          yield* outcome(stored.attemptId, "Succeeded");
        }
        yield* outcome(AttemptId.make("attempt-42-failed"), "Failed");

        const now = yield* DateTime.now;
        const prunedMillis = DateTime.toEpochMillis(now);
        const pruned = yield* store.prune(closedBefore);
        expect(pruned).toBe(4);
        const again = yield* store.prune(closedBefore);
        expect(again).toBe(0);

        const prunedRefs = yield* store.list(itemKey(context.repository, 42), Option.none());
        expect(prunedRefs.map((ref) => [ref.attemptId, ref.size, ref.sha256])).toEqual([
          ["attempt-42", output.size, output.sha256],
        ]);
        expect(
          prunedRefs.map(({ prunedAt }) => Option.map(prunedAt, DateTime.toEpochMillis)),
        ).toEqual([Option.some(prunedMillis)]);
        for (const attempt of ["attempt-42", "attempt-45", "attempt-46"]) {
          const read = yield* Effect.flip(store.read(AttemptId.make(attempt), output.name));
          expect(read).toBeInstanceOf(StepOutputPrunedError);
          const compressed = yield* Effect.flip(
            store.readCompressed(AttemptId.make(attempt), output.name),
          );
          assert(compressed._tag === "StepOutputPrunedError");
          expect(compressed.attemptId).toBe(attempt);
          expect(compressed.output).toBe(output.name);
          expect(DateTime.toEpochMillis(compressed.prunedAt)).toBe(prunedMillis);
        }
        for (const attempt of ["attempt-43", "attempt-44", "attempt-47", "attempt-schedule"]) {
          const kept = yield* store.read(AttemptId.make(attempt), output.name);
          expect(kept).toEqual(Option.some(output));
        }
        const keptRefs = yield* store.list(itemKey(context.repository, 43), Option.none());
        expect(keptRefs.map(({ prunedAt }) => prunedAt)).toEqual([Option.none()]);

        // The failed attempt's body is pruned too: it appears once the attempt succeeds.
        yield* outcome(AttemptId.make("attempt-42-failed"), "Succeeded");
        const failedRead = yield* Effect.flip(
          store.read(AttemptId.make("attempt-42-failed"), output.name),
        );
        expect(failedRead).toBeInstanceOf(StepOutputPrunedError);

        // A rewritten body clears the prune.
        yield* store.write(at(42), [output]);
        const rewritten = yield* store.read(AttemptId.make("attempt-42"), output.name);
        expect(rewritten).toEqual(Option.some(output));
        const rewrittenRefs = yield* store.list(itemKey(context.repository, 42), Option.none());
        expect(rewrittenRefs.map(({ prunedAt }) => prunedAt)).toEqual([
          Option.none(),
          Option.some(expect.anything()),
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });
}

it.effect(
  "upgrades successful task and schedule outputs and prunes only settled items before the cutoff",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE usine_step_output_migrations (migration_id INTEGER PRIMARY KEY, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, name TEXT NOT NULL)`;
      yield* sql`INSERT INTO usine_step_output_migrations (migration_id,name) VALUES (1,'step_outputs'),(2,'pruned_at')`;
      yield* sql`CREATE TABLE usine_step_outputs (
          attempt_id TEXT NOT NULL, run_id TEXT NOT NULL, step_name TEXT NOT NULL,
          name TEXT NOT NULL, type TEXT NOT NULL, repository TEXT NOT NULL COLLATE NOCASE,
          item_number INTEGER, "commit" TEXT, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
          body BLOB NOT NULL, created_at TEXT NOT NULL, pruned_at TEXT, PRIMARY KEY (attempt_id, name))`;
      yield* sql`CREATE TABLE usine_attempts (attempt_id TEXT PRIMARY KEY, outcome_json TEXT)`;
      yield* sql`CREATE TABLE usine_item_projections (item_key TEXT PRIMARY KEY, settled_at TEXT)`;
      const task = ItemKey.make(jsonKey(["github", "acme/demo", 42]));
      const schedule = ItemKey.make(jsonKey(["schedule", "acme/demo"]));
      const settled = "2026-12-01T00:00:00.000Z";
      yield* sql`INSERT INTO usine_item_projections VALUES (${task},${settled})`;
      for (const [attempt, number] of [
        ["task", 42],
        ["schedule", null],
      ] as const) {
        yield* sql`INSERT INTO usine_attempts VALUES (${attempt},'{"_tag":"Succeeded"}')`;
        yield* sql`INSERT INTO usine_step_outputs VALUES (${attempt},'run','execute',${output.name},${output.type},'Acme/Demo',${number},NULL,26,${output.sha256},X'01',${settled},NULL)`;
      }
      const services = yield* Layer.build(sqliteStepOutputLayer);
      const store = Context.get(services, StepOutputStore);
      const refs = yield* store.list(task, Option.some(output.type));
      assert.deepStrictEqual(
        refs.map(({ attemptId }) => attemptId),
        ["task"],
      );
      const atCutoff = yield* store.prune(DateTime.makeUnsafe(settled));
      assert.strictEqual(atCutoff, 0);
      const pastCutoff = yield* store.prune(DateTime.makeUnsafe("2026-12-01T00:00:01.000Z"));
      assert.strictEqual(pastCutoff, 1);
      const ticks = yield* store.list(schedule, Option.none());
      assert.deepStrictEqual(
        ticks.map(({ prunedAt }) => prunedAt),
        [Option.none()],
      );
    }).pipe(Effect.scoped, Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
