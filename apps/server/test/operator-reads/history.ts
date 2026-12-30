import { jsonKey } from "@usine/core/json-key";
import type { DedupKey, EventId } from "@usine/core/event";
import type { ItemKey } from "@usine/core/item";
import { RunId } from "@usine/core/run";
import type { ItemContentHash } from "@usine/engine/item-projection";
import { Array as EffectArray, DateTime, Effect } from "effect";
import { SqlClient } from "effect/sql";

/**
 * A closed run to write as a copy of `template`, which the engine wrote, with its attempts. Its
 * event has the `eventPayload` of its `ItemCopy`, or the template's payload when its item isn't a
 * copy.
 */
export interface ClosedRunCopy {
  readonly template: RunId;
  readonly itemKey: ItemKey;
  readonly eventId: EventId;
  readonly dedupKey: DedupKey;
}

/** An item to write as a copy of `template`, with its loop and cycle records. */
export interface ItemCopy {
  readonly template: ItemKey;
  readonly itemKey: ItemKey;
  readonly ordinal: number;
  readonly contentHash: ItemContentHash;
  readonly payload: string;
  readonly eventPayload: string;
  /** The event that the loop observed last on this item. */
  readonly observedEventId: EventId;
}

/**
 * Writes `items` and `runs` as copies of rows that the engine wrote, in one transaction. The engine
 * runs dozens of statements to submit and close one run, so a history of hundreds of runs takes
 * most of a test's time. A copy keeps every column that isn't named here, so it follows the schema.
 * The activity entries and effect moments of a template aren't copied.
 */
export const copyHistory = Effect.fn("test.copyHistory")(function* (
  items: ReadonlyArray<ItemCopy>,
  runs: EffectArray.NonEmptyReadonlyArray<ClosedRunCopy>,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const templates = [...new Set(runs.map(({ template }) => template))];
  yield* Effect.annotateCurrentSpan({ templates, items: items.length, runs: runs.length });
  /** Inserts one copy of the matching `table` row for each row of `source`. */
  const copyRows = Effect.fn("test.copyRows")(function* (
    source: "item_copies" | "run_copies",
    table: string,
    match: string,
    changed: Readonly<Record<string, string>>,
  ) {
    yield* Effect.annotateCurrentSpan({ source, table, templates });
    const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info(${table})`;
    const names = columns.map(({ name }) => name);
    const values = names.map((name) => changed[name] ?? `template.${name}`);
    yield* sql.unsafe(
      `INSERT INTO ${table} (${names.join(", ")}) SELECT ${values.join(", ")}
       FROM ${source} AS copy JOIN ${table} AS template ON ${match} ORDER BY copy.rowid`,
    );
  });

  yield* Effect.gen(function* () {
    yield* sql`CREATE TEMP TABLE item_copies (template, item_key PRIMARY KEY, ordinal, content_hash, payload, event_payload, observed_event_id)`;
    yield* sql`CREATE TEMP TABLE run_copies (template, run_id, item_key, event_id, dedup_key, closed_at)`;
    for (const item of items)
      yield* sql`INSERT INTO item_copies VALUES (${item.template}, ${item.itemKey}, ${item.ordinal}, ${item.contentHash}, ${item.payload}, ${item.eventPayload}, ${item.observedEventId})`;
    yield* sql`INSERT INTO run_copies ${sql.insert(
      EffectArray.map(runs, (run, index) => ({
        template: run.template,
        // As long as an engine run ID, so the copies don't change the size of a response.
        run_id: RunId.make((index + 1).toString(16).padStart(32, "0")),
        item_key: run.itemKey,
        event_id: run.eventId,
        dedup_key: run.dedupKey,
        closed_at: DateTime.formatIso(DateTime.add(now, { milliseconds: index })),
      })),
    )}`;

    // Each table comes after the tables that its foreign keys name.
    const event =
      "template.event_id = (SELECT event_id FROM usine_runs WHERE run_id = copy.template)";
    const run = "template.run_id = copy.template";
    const item = "template.item_key = copy.template";
    // An attempt ID starts with the ID of its run.
    const attemptId = (template: string) =>
      `copy.run_id || substr(${template}, length(copy.template) + 1)`;
    const result = (column: string) =>
      `json_replace(${column}, '$.attemptId', ${attemptId(`json_extract(${column}, '$.attemptId')`)})`;
    yield* copyRows("item_copies", "usine_item_projections", item, {
      item_key: "copy.item_key",
      ordinal: "copy.ordinal",
      content_hash: "copy.content_hash",
      payload_json: "copy.payload",
    });
    yield* copyRows("item_copies", "usine_item_cycle_budgets", item, { item_key: "copy.item_key" });
    yield* copyRows("run_copies", "usine_events", event, {
      event_id: "copy.event_id",
      dedup_key: "copy.dedup_key",
      payload_json:
        "coalesce((SELECT event_payload FROM item_copies WHERE item_key = copy.item_key), template.payload_json)",
    });
    yield* copyRows("run_copies", "usine_trigger_events", event, {
      event_id: "copy.event_id",
      item_key: "copy.item_key",
    });
    yield* copyRows("run_copies", "usine_runs", run, {
      run_id: "copy.run_id",
      event_id: "copy.event_id",
      closed_at: "copy.closed_at",
    });
    yield* copyRows("run_copies", "usine_steps", run, {
      run_id: "copy.run_id",
      result: result("template.result"),
    });
    yield* copyRows("run_copies", "usine_attempts", run, {
      attempt_id: attemptId("template.attempt_id"),
      run_id: "copy.run_id",
      result_json: result("template.result_json"),
    });
    yield* copyRows("run_copies", "usine_cycle_reservations", run, {
      run_id: "copy.run_id",
      item_key: "copy.item_key",
    });
    yield* copyRows(
      "run_copies",
      "usine_factory_events",
      "json_extract(template.payload_json, '$.run.id') = copy.template",
      {
        sequence: "NULL",
        subject_key: "json_array(copy.run_id, copy.closed_at)",
        recorded_at: "copy.closed_at",
        payload_json:
          "json_set(template.payload_json, '$.run.id', copy.run_id, '$.run.closedAt', copy.closed_at, '$.itemKey', copy.item_key)",
      },
    );
    yield* copyRows("item_copies", "usine_loop_items", item, {
      item_key: "copy.item_key",
      observed_event_id: "copy.observed_event_id",
    });
    yield* sql`DROP TABLE item_copies`;
    yield* sql`DROP TABLE run_copies`;
  }).pipe(sql.withTransaction);
  yield* Effect.logInfo("Copied the closed run history", {
    items: items.length,
    runs: runs.length,
    templates: jsonKey(templates),
  });
});
