import { gitHubCursorsOverStore } from "./support/polling.ts";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { InstanceDirectory } from "@usine/core/instance";
import { RepositoryName } from "@usine/core/repository";
import { CursorKey, CursorStore } from "@usine/engine/cursor";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import {
  AppSlug,
  CoveredProject,
  GitHubApp,
  GitHubRateLimitError,
  Installation,
  InstallationId,
  RepositoryId,
  WebhookDelivery,
  WebhookDeliveryId,
} from "@usine/github/github-app";
import { DateTime, Deferred, Effect, Fiber, FileSystem, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { WebhookDeliveries } from "../src/plugins/bundled/github/polling/deliveries.ts";
import { PollingTriggers } from "../src/plugins/bundled/github/polling/polling.ts";
import type { GitHubSettings } from "../src/plugins/bundled/github/settings.ts";
import { GitHubBackoff } from "../src/github-client/backoff.ts";
import { TestPolling, testPluginGitHubLayer } from "./support/polling.ts";
import { fixedInstance } from "./support/current-instance.ts";
import {
  GitHubPolling,
  RepositoryNotModified,
  RepositoryLabelCatalog,
} from "@usine/github/polling";
import { PluginGitHub } from "@usine/github/plugin";
import { PluginSettings } from "@usine/plugin/host";
import { memoryCursorStore, pollingTestLayer, unmovedBaseRefHead } from "./support/polling.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const installation = Installation.make({
  id: InstallationId.make(77),
  accountLogin: "basaltbytes",
  appSlug: AppSlug.make("usine-test"),
  workflows: "granted",
  checks: "granted",
});
const project = CoveredProject.make({
  installationId: installation.id,
  repository,
  repositoryId: RepositoryId.make(99),
});
const instance = (mode: "off" | "deliveries") =>
  Effect.gen(function* () {
    return LoadedInstance.make({
      config: yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository }],
        webhooks: { mode },
      }),
      agents: [],
      loops: [],
      invalidAgents: [],
      quarantinedLoops: [],
      warnings: [],
    });
  });
const delivery = (id: string, event: string, repositoryId: number | null) =>
  Schema.decodeEffect(WebhookDelivery)({ id, event, repositoryId }).pipe(
    Effect.mapError((cause) =>
      InvalidGitHubResponseError.make({
        operation: "poll-webhook-deliveries",
        message: "Invalid delivery fixture",
        detail: cause.message,
      }),
    ),
  );

const appLayer = (deliveries: GitHubApp["Service"]["deliveries"]) =>
  Layer.mock(GitHubApp)({
    installation: Effect.succeed(installation),
    projectAccess: () => Effect.succeed([project]),
    deliveries,
  });

/** The settings of the `github` plugin that reads the App's deliveries. */
const deliveriesSettings = Layer.succeed(PluginSettings<GitHubSettings>(), {
  pollInterval: 60,
  webhooks: "deliveries",
});

/** The `github` host service over the App of `app`, which polls no repository. */
const pluginGitHub = (app: Layer.Layer<GitHubApp>) =>
  testPluginGitHubLayer.pipe(
    Layer.provide(Layer.mergeAll(app, GitHubBackoff.layer, Layer.mock(GitHubPolling)({}))),
  );

/** The App's deliveries, as the `github` host service lends them. */
const lentApp = Effect.flatMap(Effect.service(PluginGitHub), ({ app }) =>
  Effect.fromOption(app),
).pipe(Effect.orDie);

/** The key of the newest delivery read, among the cursors. */
const key = CursorKey.make("plugin:github:deliveries");

describe("Webhook delivery polling", () => {
  it.live.each(["absent", "legacy number"])(
    "persists the exact newest ID and resumes after reopening SQLite with an initially %s cursor",
    (initialCursor) =>
      Effect.gen(function* () {
        const currentDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-deliveries-",
        });
        const directory = InstanceDirectory.make(currentDirectory);
        const hints: Array<RepositoryName> = [];
        const signals: Array<RepositoryName> = [];
        const seen: Array<Option.Option<WebhookDeliveryId>> = [];
        const app = appLayer((after) =>
          Effect.gen(function* () {
            seen.push(after);
            return [
              yield* delivery("9", "ping", null),
              yield* delivery("3851199271760044123", "ping", null),
              yield* delivery("3851199271760044122", "issues", 100),
              yield* delivery("3851199271760044121", "issues", 99),
              yield* delivery("3851199271760044120", "pull_request", 99),
            ].filter(({ id }) => Option.isNone(after) || BigInt(id) > BigInt(after.value));
          }),
        );
        const polling = Layer.mock(PollingTriggers)({
          hint: (name) =>
            Effect.sync(() => {
              hints.push(name);
            }),
        });
        if (initialCursor === "legacy number") {
          yield* Effect.gen(function* () {
            yield* (yield* CursorStore).write(key, Schema.Int, 9);
          }).pipe(
            Effect.provide(CursorStore.layer.pipe(Layer.provideMerge(localSqliteLayer(directory)))),
          );
        }
        const cycle = Effect.gen(function* () {
          const lent = yield* lentApp;
          yield* (yield* WebhookDeliveries).poll(lent, (name) =>
            Effect.sync(() => {
              signals.push(name);
            }),
          );

          const stored = yield* (yield* CursorStore).read(key, Schema.String);
          assert.deepStrictEqual(stored, Option.some("3851199271760044123"));
        }).pipe(
          Effect.provide(
            WebhookDeliveries.layer.pipe(
              Layer.provide(gitHubCursorsOverStore),
              Layer.provideMerge(pluginGitHub(app)),
              Layer.provideMerge(polling),
              Layer.provide(deliveriesSettings),
              Layer.provideMerge(CursorStore.layer),
            ),
          ),
        );
        yield* cycle.pipe(Effect.provide(localSqliteLayer(directory)));
        assert.deepStrictEqual(hints, [repository]);
        assert.deepStrictEqual(signals, [repository]);
        yield* cycle.pipe(Effect.provide(localSqliteLayer(directory)));
        assert.deepStrictEqual(hints, [repository]);
        assert.deepStrictEqual(signals, [repository]);
        assert.deepStrictEqual(seen, [
          Option.none(),
          Option.some(WebhookDeliveryId.make("3851199271760044123")),
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refreshes a delivered repository once through change detection before the backstop",
    () => {
      let requests = 0;
      const cursors = memoryCursorStore();
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        missingIssues: () => Effect.succeed([]),
        labels: () =>
          Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
        changes: (_repository, cursor) =>
          Effect.sync(() => {
            requests += 1;
            return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
          }),
        snapshot: () => Effect.die("no changed item"),
      };
      const polling = pollingTestLayer(github, [], undefined, undefined, cursors.store);
      const app = appLayer((after) =>
        Effect.gen(function* () {
          return yield* Effect.succeed(
            Option.isSome(after) ? [] : [yield* delivery("1", "issues", 99)],
          );
        }),
      );
      const source = WebhookDeliveries.layer.pipe(
        Layer.provide(gitHubCursorsOverStore),
        Layer.provideMerge(polling),
        Layer.provide(deliveriesSettings),
        Layer.provideMerge(
          testPluginGitHubLayer.pipe(
            Layer.provide(
              Layer.mergeAll(app, GitHubBackoff.layer, Layer.succeed(GitHubPolling)(github)),
            ),
          ),
        ),
        Layer.provide(Layer.succeed(CursorStore)(cursors.store)),
      );
      return Effect.gen(function* () {
        const poller = yield* TestPolling;
        const deliveries = yield* WebhookDeliveries;
        const current = yield* instance("deliveries");
        const lent = yield* lentApp;
        const fiber = yield* poller.run(fixedInstance(current)).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(requests, 1);
        yield* deliveries.poll(lent, () => Effect.void);
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(requests, 2);
        yield* deliveries.poll(lent, () => Effect.void);
        yield* TestClock.adjust("59997 millis");
        assert.strictEqual(requests, 2);
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(requests, 3);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(source));
    },
  );

  it.effect("honors delivery API rate limits and retries without advancing the cursor", () => {
    const started = Deferred.makeUnsafe<void>();
    let requests = 0;
    const app = appLayer(() =>
      Effect.suspend(() => {
        requests += 1;
        return requests === 1
          ? Effect.fail(
              GitHubRateLimitError.make({
                operation: "poll-webhook-deliveries",
                retryAt: DateTime.makeUnsafe(30000),
                message: "Wait",
              }),
            ).pipe(Effect.tapError(() => Deferred.succeed(started, undefined)))
          : Effect.succeed([]);
      }),
    );
    const cursors = memoryCursorStore();
    return Effect.gen(function* () {
      const source = yield* WebhookDeliveries;
      const fiber = yield* source.run(() => Effect.void).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("29999 millis");
      assert.strictEqual(requests, 1);
      assert.strictEqual(cursors.stored.size, 0);
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(requests, 2);
      yield* Fiber.interrupt(fiber);
    }).pipe(
      Effect.provide(
        WebhookDeliveries.layer.pipe(
          Layer.provide(gitHubCursorsOverStore),
          Layer.provideMerge(pluginGitHub(app)),
          Layer.provideMerge(Layer.mock(PollingTriggers)({})),
          Layer.provide(deliveriesSettings),
          Layer.provideMerge(Layer.succeed(CursorStore)(cursors.store)),
        ),
      ),
    );
  });
});
