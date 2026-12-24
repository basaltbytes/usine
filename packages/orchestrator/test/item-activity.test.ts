import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActivitySequence, type ActivityType } from "@usine/core/activity";
import { jsonKey } from "@usine/core/json-key";
import { InstanceDirectory } from "@usine/core/instance";
import { RepositoryName } from "@usine/core/repository";
import { ActivityLog } from "@usine/engine/activity";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { gitHubItemKey } from "@usine/github/item";
import { type GitHubItemKind, gitHubPluginName, kindStream } from "@usine/github/items";
import { DateTime, Effect, FileSystem, Layer, Option, type Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { gitHubItemActivityLayer } from "../src/activity/item-activity.ts";
import { testAppLayer } from "./support/github-app.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const head = "a".repeat(40);
const gitHubTime = (at: DateTime.Utc) => DateTime.formatIso(at).replace(/\.\d+Z$/u, "Z");

/** Runs `test` on a new store whose log reads GitHub payloads as the App `usine-test`. */
const withStore = <A, E>(
  test: Effect.Effect<
    A,
    E,
    ActivityLog | ItemProjectionReader | ItemProjectionWriter | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-item-activity-",
    });
    const store = Layer.mergeAll(
      ActivityLog.layer,
      ItemProjectionReader.layer,
      ItemProjectionWriter.layer,
    ).pipe(
      Layer.provide(gitHubItemActivityLayer.pipe(Layer.provide(testAppLayer))),
      Layer.provideMerge(localSqliteLayer(InstanceDirectory.make(folder))),
    );
    return yield* test.pipe(Effect.provide(store));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const observe = Effect.fn("observe")(function* (
  kind: GitHubItemKind,
  number: number,
  payload: Schema.JsonObject,
) {
  const items = yield* ItemProjectionWriter;
  yield* items.upsert(
    ItemProjection.make({
      itemKey: gitHubItemKey(repository, number),
      repository: Option.some(repository),
      source: gitHubPluginName,
      stream: kindStream(kind),
      ordinal: number,
      contentHash: ItemContentHash.make(jsonKey(payload)),
      payload,
    }),
  );
});

const logged = Effect.gen(function* () {
  const log = yield* ActivityLog;
  const { entries } = yield* log.page({
    cursor: { _tag: "After", sequence: ActivitySequence.make(0) },
    limit: 100,
    scope: { _tag: "Instance" },
    categories: Option.none(),
    project: Option.none(),
    itemKey: Option.none(),
    run: Option.none(),
    failed: Option.none(),
  });
  return entries.map(({ event, actor, at, run }) => ({
    type: event.type,
    details: event.details,
    by: Option.getOrNull(Option.map(actor, ({ kind, name }) => `${kind} ${name}`)),
    at: gitHubTime(at),
    run: Option.getOrNull(Option.map(run, String)),
  }));
});

const issue = (createdAt: DateTime.Utc, fields: Schema.JsonObject = {}): Schema.JsonObject => ({
  state: "OPEN",
  createdAt: gitHubTime(createdAt),
  updatedAt: gitHubTime(createdAt),
  closedAt: null,
  author: { login: "octocat" },
  labels: { totalCount: 0, nodes: [] },
  labelEvents: {},
  ...fields,
});
const pullRequest = (
  createdAt: DateTime.Utc,
  fields: Schema.JsonObject = {},
): Schema.JsonObject => ({
  ...issue(createdAt),
  mergedAt: null,
  headRefOid: head,
  statusCheckRollup: null,
  reviews: { totalCount: 0, nodes: [] },
  ...fields,
});
const labels = (...names: ReadonlyArray<string>) => ({
  totalCount: names.length,
  nodes: names.map((name) => ({ name })),
});

describe("GitHub item activity", () => {
  it.live("logs only the new issues when it first reads a repository", () =>
    withStore(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { minutes: 2 });
        for (const number of [1, 2, 3])
          yield* observe("issue", number, issue(DateTime.subtract(now, { days: number })));
        yield* observe("issue", 4, issue(created));
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          {
            type: "item.opened",
            details: {},
            by: "github octocat",
            at: gitHubTime(created),
            run: null,
          },
        ]);
      }),
    ),
  );

  it.live("logs each result of the checks on a head, and nothing while they run", () =>
    withStore(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        const next = "b".repeat(40);
        for (const [oid, state] of [
          [head, "PENDING"],
          [head, "FAILURE"],
          [head, "PENDING"],
          [head, "SUCCESS"],
          [next, "SUCCESS"],
          [next, "EXPECTED"],
        ] as const)
          yield* observe(
            "pr",
            5,
            pullRequest(created, { headRefOid: oid, statusCheckRollup: { state } }),
          );
        // A change of something else must not repeat the last result.
        yield* observe("pr", 5, pullRequest(created, { headRefOid: next, title: "Renamed" }));
        const entries = yield* logged;
        assert.deepStrictEqual(
          entries.map(({ type, details, by }) => ({ type, details, by })),
          [
            { type: "checks.failed", details: { head }, by: "github GitHub" },
            { type: "checks.passed", details: { head }, by: "github GitHub" },
            { type: "checks.passed", details: { head: next }, by: "github GitHub" },
          ],
        );
      }),
    ),
  );

  it.live("stores an item whose payload the log can't read, without entries", () =>
    withStore(
      Effect.gen(function* () {
        const reader = yield* ItemProjectionReader;
        const now = yield* DateTime.now;
        const unreadable = { state: "OPEN", createdAt: "yesterday" };
        yield* observe("issue", 6, unreadable);
        yield* observe("issue", 6, issue(now));
        yield* observe("issue", 6, unreadable);
        const stored = yield* reader.get(gitHubItemKey(repository, 6));
        assert.deepStrictEqual(
          Option.map(stored, ({ payload }) => payload),
          Option.some(unreadable),
        );
        const entries = yield* logged;
        assert.deepStrictEqual(entries, []);
      }),
    ),
  );

  it.live(
    "tells an agent's label changes from a person's, and leaves an unknown remover empty",
    () =>
      withStore(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const created = DateTime.subtract(now, { days: 1 });
          const applied = DateTime.formatIso(DateTime.subtract(now, { minutes: 3 }));
          const itemKey = gitHubItemKey(repository, 7);
          // The label reader joins the Run and its Attempt, so their other columns can be anything.
          yield* sql`INSERT INTO usine_events (event_id, dedup_key, payload_json, received_at)
          VALUES ('event', 'event', '{}', ${applied})`;
          yield* sql`INSERT INTO usine_trigger_events
          (event_id, item_key, loop_name, step_name, approval, repository, revision, task, agent_json)
          VALUES ('event', ${itemKey}, 'usine/implement', 'implement', 'none', ${repository}, ${head}, 'Implement', '{}')`;
          yield* sql`INSERT INTO usine_runs
          (run_id, event_id, loop_name, state_json, opened_at, repository, revision, task, agent_json)
          VALUES ('run', 'event', 'usine/implement', '{"_tag":"Pending"}', ${applied}, ${repository}, ${head}, 'Implement', '{}')`;
          yield* sql`INSERT INTO usine_steps (run_id, step_name) VALUES ('run', 'implement')`;
          yield* sql`INSERT INTO usine_attempts
          (attempt_id, run_id, step_name, worker_name, attempt_number, brain_json, task, agent, started_at)
          VALUES ('attempt', 'run', 'implement', 'local', 1, '{}', 'Implement', 'developer', ${applied})`;
          yield* sql`INSERT INTO usine_effect_applications
          (application_key, run_id, attempt_id, loop_name, repository, effect, origin, target_key, moment, args_json, state, started_at, ended_at)
          VALUES ('key', 'run', 'attempt', 'usine/implement', ${repository}, 'github.labels', 'driver', ${itemKey}, 'start',
            ${jsonKey({ add: ["In Progress"], remove: ["ready"] })}, 'applied', ${applied}, ${applied})`;
          yield* observe("issue", 7, issue(created, { labels: labels("ready", "old") }));
          const at = DateTime.subtract(now, { minutes: 2 });
          const setBy = (login: string, type: string) => ({
            actor: { login, type },
            createdAt: gitHubTime(at),
          });
          yield* observe(
            "issue",
            7,
            issue(created, {
              updatedAt: gitHubTime(now),
              labels: labels("in progress", "bug", "chore"),
              labelEvents: {
                "in progress": setBy("usine-test", "Bot"),
                bug: setBy("octocat", "User"),
                // A user can have the login that GitHub gives the App's bot.
                chore: setBy("usine-test", "User"),
              },
            }),
          );
          const entries = (yield* logged).map(({ details, by, run }) => ({ details, by, run }));
          assert.sameDeepMembers(entries, [
            {
              details: { added: ["in progress"], removed: ["ready"] },
              by: "agent developer",
              run: "run",
            },
            { details: { added: ["bug"], removed: [] }, by: "github octocat", run: null },
            { details: { added: ["chore"], removed: [] }, by: "github usine-test", run: null },
            { details: { added: [], removed: ["old"] }, by: null, run: null },
          ]);
        }),
      ),
  );

  it.live("logs a pull request's reviews once, then its close, reopening, and merge", () =>
    withStore(
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const created = DateTime.subtract(now, { days: 1 });
        const at = (minutes: number) => gitHubTime(DateTime.subtract(now, { minutes }));
        const review = (state: string, minutes: number) => ({
          author: { login: "reviewer" },
          state,
          submittedAt: at(minutes),
          body: "",
          commit: null,
        });
        const reviews = (...nodes: ReadonlyArray<ReturnType<typeof review>>) => ({
          reviews: { totalCount: nodes.length, nodes },
        });
        yield* observe("pr", 8, pullRequest(created, reviews(review("APPROVED", 60))));
        const reviewed = reviews(
          // An older review can enter the last ones that the payload has.
          review("CHANGES_REQUESTED", 90),
          review("DISMISSED", 60),
          review("COMMENTED", 50),
          review("CHANGES_REQUESTED", 40),
        );
        yield* observe("pr", 8, pullRequest(created, reviewed));
        for (const fields of [
          { state: "CLOSED", updatedAt: at(30) },
          { state: "OPEN", updatedAt: at(20) },
          { state: "MERGED", updatedAt: at(5), mergedAt: at(10) },
        ])
          yield* observe("pr", 8, pullRequest(created, { ...reviewed, ...fields }));
        const entry = (type: ActivityType, minutes: number, by: string | null, details = {}) => ({
          type,
          details,
          by,
          at: at(minutes),
          run: null,
        });
        const entries = yield* logged;
        assert.deepStrictEqual(entries, [
          entry("item.reviewed", 40, "github reviewer", { state: "changes-requested" }),
          entry("item.closed", 30, null),
          entry("item.reopened", 20, null),
          entry("item.merged", 10, null),
        ]);
      }),
    ),
  );
});
