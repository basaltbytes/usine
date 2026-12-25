import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { ActivityPageView } from "@usine/api/activity";
import type { ActivityLogQuery } from "@usine/api/operator";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { memoryConfigurationLayer } from "@usine/config/memory";
import { ConfigParser } from "@usine/config/parser";
import {
  administratorPermissions,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
} from "@usine/core/access";
import { type ActivityEvent, ActivitySequence } from "@usine/core/activity";
import { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ActivityLog } from "@usine/engine/activity";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { gitHubItemKey } from "@usine/github/item";
import { gitHubPluginName, kindStream } from "@usine/github/items";
import { Operator, PAGE_BYTES } from "@usine/orchestrator/operator";
import { operatorObservationLayer } from "@usine/orchestrator/runtime";
import { DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { fixedInstanceLayer } from "../../../packages/orchestrator/test/support/current-instance.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs, celWithStreams, loadedBundledPlugins } from "./streams.ts";

it.live("reads one or more categories of the activity log, and refuses two cursors", () =>
  Effect.gen(function* () {
    const queries: Array<ActivityLogQuery> = [];
    const operator = Layer.mock(Operator)({
      activity: (query) => {
        queries.push(query);
        const page = ActivityPageView.make({ entries: [], next: null });
        return Effect.succeed(query.project === undefined ? Option.some(page) : Option.none());
      },
    });
    const app = HttpRouter.toWebHandler(
      apiRoutes.pipe(
        Layer.provide(apiCatalogs),
        HttpRouter.provideRequest(
          Layer.merge(operator, Layer.succeed(RequestPermissions, administratorPermissions)),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const read = Effect.fn(function* (search: string) {
      const response = yield* Effect.promise(() =>
        app.handler(new Request(`http://localhost/api/activity?${search}`)),
      );
      const body = yield* Effect.promise(() => response.json());
      return { status: response.status, body };
    });
    const one = yield* read("after=0&category=runs&failed=true");
    assert.deepStrictEqual(one, { status: 200, body: { entries: [], next: null } });
    yield* read("category=runs&category=checks&limit=100");
    assert.deepStrictEqual(queries, [
      { after: ActivitySequence.make(0), category: ["runs"], failed: true },
      { category: ["runs", "checks"], limit: 100 },
    ]);
    for (const search of ["before=9&after=3", "limit=101", "category=comments"]) {
      const refused = yield* read(search);
      assert.strictEqual(refused.status, 400, search);
      assert.strictEqual(refused.body.code, "request.invalid", search);
    }
    assert.lengthOf(queries, 2);
    const unknown = yield* read("project=removed");
    assert.strictEqual(unknown.status, 404);
    assert.strictEqual(unknown.body.code, "usine.project_not_found");
  }).pipe(Effect.scoped),
);

const open = RepositoryName.make("acme/open");
const secret = RepositoryName.make("acme/secret");
const instance = Schema.decodeEffect(UsineConfig)({
  version: 2,
  repos: [{ name: open }, { name: secret }],
  projects: [
    { id: "open", name: "Open", repositories: [open] },
    { id: "private", name: "Private", repositories: [secret] },
  ],
}).pipe(
  Effect.map((config) =>
    LoadedInstance.make({
      config,
      agents: [],
      invalidAgents: [],
      loops: [],
      quarantinedLoops: [],
      warnings: [],
    }),
  ),
);
const memberOfOpen = [
  PermissionGrant.make({
    permission: "read",
    scope: ProjectScope.make({ project: ProjectId.make("open") }),
  }),
];

const store = (repository: RepositoryName, number: number, payload: Schema.JsonObject) =>
  Effect.flatMap(ItemProjectionWriter, (items) =>
    items.upsert(
      ItemProjection.make({
        itemKey: gitHubItemKey(repository, number),
        repository: Option.some(repository),
        source: gitHubPluginName,
        stream: kindStream("issue"),
        ordinal: number,
        contentHash: ItemContentHash.make(jsonKey(payload)),
        payload,
      }),
    ),
  );
const append = (
  event: ActivityEvent,
  fields: Partial<Parameters<ActivityLog["Service"]["append"]>[0]>,
) =>
  Effect.gen(function* () {
    const log = yield* ActivityLog;
    yield* log.append({
      event,
      // The server deletes entries that are older than 90 days when it opens the store.
      at: yield* DateTime.now,
      actor: Option.none(),
      repository: Option.some(open),
      itemKey: Option.none(),
      run: Option.none(),
      loop: Option.none(),
      onceKey: Option.none(),
      ...fields,
    });
  });

/**
 * Writes a store with `seed`, and serves the API of setup mode over it. Setup mode reads the log
 * as the runtime does, and needs no GitHub.
 */
const logServer = Effect.fn("test.logServer")(function* <E>(
  seed: Effect.Effect<unknown, E, ActivityLog | ItemProjectionWriter>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-activity-http-",
  });
  const directory = InstanceDirectory.make(folder);
  yield* seed.pipe(
    Effect.provide(
      Layer.merge(ActivityLog.layer, ItemProjectionWriter.layer).pipe(
        Layer.provide(localSqliteLayer(directory)),
      ),
    ),
    Effect.scoped,
  );
  const loaded = yield* instance;
  const operator = Operator.setup("GitHubAppNotConfiguredError").pipe(
    Layer.provide(operatorObservationLayer(directory)),
    Layer.provide(fixedInstanceLayer(loaded)),
    Layer.provide(loadedBundledPlugins),
    Layer.provide(memoryConfigurationLayer),
    Layer.provide(ConfigParser.layer.pipe(Layer.provide(celWithStreams))),
    Layer.provide(apiCatalogs),
  );
  const services = yield* Layer.build(operator);
  return Effect.fn(function* (grants: ReadonlyArray<PermissionGrant>, query: string) {
    const app = HttpRouter.toWebHandler(
      apiRoutes.pipe(
        Layer.provide(apiCatalogs),
        HttpRouter.provideRequest(
          Layer.merge(Layer.succeedContext(services), Layer.succeed(RequestPermissions, grants)),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const response = yield* Effect.promise(() =>
      app.handler(new Request(`http://localhost/api/activity?${query}`)),
    );
    const text = yield* Effect.promise(() => response.text());
    return { status: response.status, text };
  }, Effect.scoped);
});
const decodePage = Schema.decodeUnknownEffect(Schema.fromJsonString(ActivityPageView));
const url = (repository: RepositoryName, number: number) =>
  `https://github.com/${repository}/issues/${number}`;
const head = CommitSha.make("a".repeat(40));

it.live("shows a member of one project only that project's entries, and hides foreign items", () =>
  Effect.gen(function* () {
    const read = yield* logServer(
      Effect.gen(function* () {
        const implement = LoopName.make("open/implement");
        yield* store(open, 1, { title: "Public", url: url(open, 1) });
        yield* store(secret, 2, { title: "Classified", url: url(secret, 2) });
        yield* store(open, 4, { title: 123, url: "" });
        yield* append(
          { type: "run.opened", details: { approval: false } },
          {
            itemKey: Option.some(gitHubItemKey(open, 1)),
            run: Option.some(RunId.make("run-1")),
            loop: Option.some(implement),
          },
        );
        yield* append(
          { type: "item.closed", details: {} },
          { repository: Option.some(secret), itemKey: Option.some(gitHubItemKey(secret, 2)) },
        );
        yield* append({ type: "checks.failed", details: { head } }, {});
        yield* append(
          { type: "loop.paused", details: {} },
          { repository: Option.none(), loop: Option.some(implement) },
        );
        // A run can work in another repository than the one of its item.
        yield* append(
          { type: "run.opened", details: { approval: false } },
          {
            itemKey: Option.some(gitHubItemKey(secret, 2)),
            run: Option.some(RunId.make("run-2")),
            loop: Option.some(implement),
          },
        );
        // GitHub's title and URL of this item don't have the expected types.
        yield* append(
          { type: "item.closed", details: {} },
          { itemKey: Option.some(gitHubItemKey(open, 4)) },
        );
      }),
    );
    const sequences = Effect.fn(function* (grants: ReadonlyArray<PermissionGrant>, query: string) {
      const { status, text } = yield* read(grants, query);
      assert.strictEqual(status, 200, query);
      const { entries } = yield* decodePage(text);
      return entries.map(({ sequence }): number => sequence);
    });
    const { text } = yield* read(memberOfOpen, "");
    const { entries } = yield* decodePage(text);
    assert.deepStrictEqual(
      entries.map(({ sequence, item, summary }) => [sequence, item?.title ?? null, summary]),
      [
        [6, null, "#4 was closed"],
        [5, null, "open/implement opened a run"],
        [3, null, "Checks failed"],
        [1, "Public", "open/implement opened a run on #1"],
      ],
    );
    assert.notInclude(text, "secret");
    assert.notInclude(text, "Classified");
    const ofItem = (repository: RepositoryName, number: number) =>
      `item=${encodeURIComponent(gitHubItemKey(repository, number))}`;
    for (const [query, expected] of [
      ["project=open", [6, 5, 3, 1]],
      ["category=checks", [3]],
      ["category=checks&category=items", [6, 3]],
      ["failed=true", [3]],
      ["failed=false", [6, 5, 1]],
      ["run=run-1", [1]],
      [ofItem(open, 1), [1]],
      [ofItem(secret, 2), []],
    ] as const) {
      const found = yield* sequences(memberOfOpen, query);
      assert.deepStrictEqual(found, [...expected], query);
    }
    const refused = yield* read(memberOfOpen, "project=private");
    assert.strictEqual(refused.status, 403);
    for (const [query, expected] of [
      ["", [6, 5, 4, 3, 2, 1]],
      ["project=open", [6, 5, 4, 3, 1]],
      ["project=private", [2]],
      [ofItem(secret, 2), [5, 2]],
    ] as const) {
      const found = yield* sequences(administratorPermissions, query);
      assert.deepStrictEqual(found, [...expected], query);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("ends a page before its byte limit and continues it from the cursor", () =>
  Effect.gen(function* () {
    const read = yield* logServer(
      Effect.forEach([1, 2, 3], (number) =>
        Effect.andThen(
          store(open, number, { title: "x".repeat(7_800), url: url(open, number) }),
          append(
            { type: "item.closed", details: {} },
            { itemKey: Option.some(gitHubItemKey(open, number)) },
          ),
        ),
      ),
    );
    const pages: Array<{ readonly entries: ReadonlyArray<number>; readonly next: number | null }> =
      [];
    for (const query of ["limit=3", "limit=3&before=2"]) {
      const { text } = yield* read(memberOfOpen, query);
      assert.isAtMost(new TextEncoder().encode(text).length, PAGE_BYTES);
      const { entries, next } = yield* decodePage(text);
      pages.push({ entries: entries.map(({ sequence }) => sequence), next });
    }
    assert.deepStrictEqual(pages, [
      { entries: [3, 2], next: 2 },
      { entries: [1], next: null },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
