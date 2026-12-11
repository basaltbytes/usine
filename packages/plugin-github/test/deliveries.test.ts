import { assert, describe, it } from "@effect/vitest";
import { CursorKey } from "@usine/core/cursor";
import { RepositoryName } from "@usine/core/repository";
import { GitHubRateLimitError, WebhookDeliveryId } from "@usine/github/github-app";
import { type DeliveryPage, type PluginGitHubApp, RepositoryDelivery } from "@usine/github/plugin";
import {
  type GitHubPolling,
  RepositoryLabelCatalog,
  RepositoryNotModified,
} from "@usine/github/polling";
import { PluginCursors, PluginFailures, PluginSettings } from "@usine/plugin/host";
import { DateTime, Deferred, Effect, Fiber, Layer, Option, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { WebhookDeliveries } from "../src/polling/deliveries.ts";
import { PollingTriggers } from "../src/polling/polling.ts";
import type { GitHubSettings } from "../src/settings.ts";
import { WebhookEndpoint } from "../src/webhook-endpoint.ts";
import { fakePluginGitHub, memoryCursors, sourceContext } from "./support.ts";

const repository = RepositoryName.make("basaltbytes/usine");

/** The key of the newest delivery read, among the plugin's cursors. */
const key = CursorKey.make("deliveries");

/** The settings of the `github` plugin that reads the App's deliveries. */
const deliveriesSettings = Layer.succeed(PluginSettings<GitHubSettings>(), {
  pollInterval: 60,
  webhooks: { mode: "deliveries" },
});

/** A delivery of `event` that names `named`, or none for a ping. */
interface Delivered {
  readonly id: string;
  readonly event: string;
  readonly named: Option.Option<RepositoryName>;
}

/**
 * The App's deliveries of `delivered`, read as the `github` host service lends them: those with
 * IDs greater than `after`, without pings, and the greatest ID of those, pings included.
 */
const appOf = (
  delivered: ReadonlyArray<Delivered>,
  seen: Array<Option.Option<WebhookDeliveryId>> = [],
): PluginGitHubApp => ({
  deliveries: (after) =>
    Effect.sync(() => {
      seen.push(after);
      const read = delivered.filter(
        ({ id }) => Option.isNone(after) || BigInt(id) > BigInt(after.value),
      );
      let newest = Option.none<WebhookDeliveryId>();
      for (const { id } of read) {
        if (Option.isNone(newest) || BigInt(id) > BigInt(newest.value)) {
          newest = Option.some(WebhookDeliveryId.make(id));
        }
      }
      return {
        deliveries: read.flatMap(({ id, event, named }) =>
          Option.toArray(named).map((name) =>
            RepositoryDelivery.make({ id: WebhookDeliveryId.make(id), event, repository: name }),
          ),
        ),
        newest,
      } satisfies DeliveryPage;
    }),
  configureWebhook: () => Effect.die("the test sets no webhook"),
});

const noFailures = Layer.succeed(PluginFailures)({ replace: () => Effect.void });

describe("Webhook delivery polling", () => {
  it.effect.each(["absent", "legacy number"])(
    "persists the exact newest ID and resumes from it with an initially %s cursor",
    (initialCursor) =>
      Effect.gen(function* () {
        const stored = new Map<CursorKey, Schema.Json>();
        if (initialCursor === "legacy number") stored.set(key, 9);
        const hints: Array<RepositoryName> = [];
        const signals: Array<RepositoryName> = [];
        const seen: Array<Option.Option<WebhookDeliveryId>> = [];
        const app = appOf(
          [
            { id: "9", event: "ping", named: Option.none() },
            { id: "3851199271760044123", event: "ping", named: Option.none() },
            { id: "3851199271760044121", event: "issues", named: Option.some(repository) },
            { id: "3851199271760044120", event: "pull_request", named: Option.some(repository) },
          ],
          seen,
        );
        const polling = Layer.mock(PollingTriggers)({
          hint: (name) =>
            Effect.sync(() => {
              hints.push(name);
            }),
        });
        // Each cycle builds the plugin's services again over the same stored cursors.
        const cycle = Effect.gen(function* () {
          yield* (yield* WebhookDeliveries).poll(app, (name) =>
            Effect.sync(() => {
              signals.push(name);
            }),
          );
          const cursor = yield* (yield* PluginCursors).read(key, WebhookDeliveryId);
          assert.deepStrictEqual(
            cursor,
            Option.some(WebhookDeliveryId.make("3851199271760044123")),
          );
        }).pipe(
          Effect.provide(
            WebhookDeliveries.layer.pipe(
              Layer.provideMerge(Layer.succeed(PluginCursors)(memoryCursors(stored).cursors)),
              Layer.provide(fakePluginGitHub({ app })),
              Layer.provide(polling),
              Layer.provide(deliveriesSettings),
            ),
          ),
        );
        yield* cycle;
        assert.deepStrictEqual(hints, [repository]);
        assert.deepStrictEqual(signals, [repository]);
        yield* cycle;
        assert.deepStrictEqual(hints, [repository]);
        assert.deepStrictEqual(signals, [repository]);
        assert.deepStrictEqual(seen, [
          Option.none(),
          Option.some(WebhookDeliveryId.make("3851199271760044123")),
        ]);
        assert.deepStrictEqual(stored.get(key), "3851199271760044123");
      }),
  );

  it.effect(
    "refreshes a delivered repository once through change detection before the backstop",
    () => {
      let requests = 0;
      const polling: Partial<GitHubPolling["Service"]> = {
        missingIssues: () => Effect.succeed([]),
        labels: () =>
          Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
        changes: (_repository, cursor) =>
          Effect.sync(() => {
            requests += 1;
            return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
          }),
      };
      const app = appOf([{ id: "1", event: "issues", named: Option.some(repository) }]);
      return Effect.gen(function* () {
        const triggers = yield* PollingTriggers;
        const deliveries = yield* WebhookDeliveries;
        const fiber = yield* triggers.run(sourceContext([repository])).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(requests, 1);
        yield* deliveries.poll(app, () => Effect.void);
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(requests, 2);
        yield* deliveries.poll(app, () => Effect.void);
        yield* TestClock.adjust("59997 millis");
        assert.strictEqual(requests, 2);
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(requests, 3);
        yield* Fiber.interrupt(fiber);
      }).pipe(
        Effect.provide(
          WebhookDeliveries.layer.pipe(
            Layer.provideMerge(PollingTriggers.layer),
            Layer.provide(Layer.succeed(PluginCursors)(memoryCursors().cursors)),
            Layer.provide(fakePluginGitHub({ polling, app })),
            Layer.provide(noFailures),
            Layer.provide(WebhookEndpoint.inactive),
            Layer.provide(deliveriesSettings),
          ),
        ),
      );
    },
  );

  it.effect("writes no cursor when a read returns nothing new", () => {
    const { cursors, stored } = memoryCursors(new Map([[key, "5"]]));
    let writes = 0;
    const counted: PluginCursors["Service"] = {
      ...cursors,
      write: (cursor, schema, value) =>
        Effect.suspend(() => {
          writes += 1;
          return cursors.write(cursor, schema, value);
        }),
    };
    const app = appOf([{ id: "5", event: "issues", named: Option.some(repository) }]);
    const polling = Layer.mock(PollingTriggers)({
      hint: () => Effect.die("nothing new to hint"),
    });
    return Effect.gen(function* () {
      const source = yield* WebhookDeliveries;
      for (let poll = 0; poll < 3; poll++) yield* source.poll(app, () => Effect.void);
      assert.strictEqual(writes, 0);
      assert.deepStrictEqual(stored.get(key), "5");
    }).pipe(
      Effect.provide(
        WebhookDeliveries.layer.pipe(
          Layer.provide(Layer.succeed(PluginCursors)(counted)),
          Layer.provide(fakePluginGitHub({ app })),
          Layer.provide(polling),
          Layer.provide(deliveriesSettings),
        ),
      ),
    );
  });

  it.effect("honors delivery API rate limits and retries without advancing the cursor", () => {
    const started = Deferred.makeUnsafe<void>();
    let requests = 0;
    const app: PluginGitHubApp = {
      deliveries: () =>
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
            : Effect.succeed({ deliveries: [], newest: Option.none() });
        }),
      configureWebhook: () => Effect.die("the test sets no webhook"),
    };
    const { cursors, stored } = memoryCursors();
    return Effect.gen(function* () {
      const source = yield* WebhookDeliveries;
      const fiber = yield* source.run(() => Effect.void).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("29999 millis");
      assert.strictEqual(requests, 1);
      assert.strictEqual(stored.size, 0);
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(requests, 2);
      yield* Fiber.interrupt(fiber);
    }).pipe(
      Effect.provide(
        WebhookDeliveries.layer.pipe(
          Layer.provide(Layer.succeed(PluginCursors)(cursors)),
          Layer.provide(fakePluginGitHub({ app })),
          Layer.provide(Layer.mock(PollingTriggers)({})),
          Layer.provide(deliveriesSettings),
        ),
      ),
    );
  });
});
