import { assert, describe, it } from "@effect/vitest";
import type { PluginGitHubApp } from "@usine/github/plugin";
import { PluginSettings } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import { TestHost, testLayer } from "@usine/plugin/testing";
import type { WebhookDelivery } from "@usine/plugin/webhook";
import { DateTime, Effect, Layer, Logger, Option } from "effect";
import { TestClock } from "effect/testing";
import { webhookSilent } from "../src/messages.ts";
import { gitHubPlugin } from "../src/plugin.ts";
import type { GitHubSettings } from "../src/settings.ts";
import { WebhookEndpoint } from "../src/webhook-endpoint.ts";
import { fakePluginGitHub, sourceContext } from "./support.ts";

const publicUrl = new URL("https://usine.example.com");

/** The endpoint built with `webhooks`, and an App that records each webhook URL that it sets. */
const endpointLayer = (webhooks: GitHubSettings["webhooks"], configured: Array<string>) => {
  const app: PluginGitHubApp = {
    deliveries: () => Effect.die("the test reads no delivery"),
    configureWebhook: (url) => Effect.sync(() => configured.push(url.href)),
  };
  return WebhookEndpoint.layer.pipe(
    Layer.provide(fakePluginGitHub({ app })),
    Layer.provide(Layer.succeed(PluginSettings<GitHubSettings>(), { pollInterval: 60, webhooks })),
  );
};

describe("The github plugin's webhook endpoint", () => {
  it.effect("sets the App's webhook URL and reports silence after ten minutes", () => {
    const configured: Array<string> = [];
    return Effect.gen(function* () {
      const endpoint = yield* WebhookEndpoint;
      yield* Effect.yieldNow;
      assert.isTrue(endpoint.active);
      assert.deepStrictEqual(configured, [publicUrl.href]);
      const quiet = yield* endpoint.reports;
      assert.deepStrictEqual(quiet, []);
      yield* TestClock.adjust("10 minutes");
      const silent = yield* endpoint.reports;
      assert.deepStrictEqual(
        silent.map(({ code, data }) => [code, data]),
        [[webhookSilent.code, { publicUrl: publicUrl.href }]],
      );
      yield* endpoint.received;
      const heard = yield* endpoint.reports;
      assert.deepStrictEqual(heard, []);
    }).pipe(Effect.provide(endpointLayer({ mode: "endpoint", publicUrl }, configured)));
  });

  it.effect("logs the silence once, while each poll cycle reports it", () => {
    const warnings: Array<string> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message));
    });
    return Effect.gen(function* () {
      const endpoint = yield* WebhookEndpoint;
      yield* TestClock.adjust("10 minutes");
      const cycles = yield* Effect.forEach([1, 2, 3], () => endpoint.reports);
      assert.deepStrictEqual(
        cycles.map((reports) => reports.length),
        [1, 1, 1],
      );
      assert.strictEqual(
        warnings.filter((warning) => warning.includes("has received no verified delivery")).length,
        1,
      );
    }).pipe(
      Effect.provide(
        endpointLayer({ mode: "endpoint", publicUrl }, []).pipe(
          Layer.provideMerge(Logger.layer([logger])),
        ),
      ),
    );
  });

  it.effect("takes no delivery and sets no URL when the mode isn't endpoint", () => {
    const configured: Array<string> = [];
    return Effect.gen(function* () {
      const endpoint = yield* WebhookEndpoint;
      yield* TestClock.adjust("1 hour");
      assert.isFalse(endpoint.active);
      const reports = yield* endpoint.reports;
      assert.deepStrictEqual(reports, []);
      assert.deepStrictEqual(configured, []);
    }).pipe(Effect.provide(endpointLayer({ mode: "deliveries" }, configured)));
  });
});

/** A verified `ping` delivery, which reads no repository. */
const ping: WebhookDelivery = {
  headers: { "x-github-event": "ping" },
  body: new TextEncoder().encode("{}"),
  receivedAt: DateTime.makeUnsafe(0),
};

/**
 * The `github` plugin's layer with `webhooks`, over an App that has no delivery and sets every
 * webhook URL.
 */
const sourceLayer = (webhooks: GitHubSettings["webhooks"]) =>
  testLayer(gitHubPlugin, { settings: { pollInterval: 60, webhooks } }).pipe(
    Layer.provide(
      fakePluginGitHub({
        app: {
          deliveries: () => Effect.succeed({ deliveries: [], newest: Option.none() }),
          configureWebhook: () => Effect.void,
        },
      }),
    ),
  );

/**
 * Runs the plugin's source without repositories, and returns it with the failure codes of the
 * latest poll cycle's report, and the number of cycles that reported.
 */
const runSource = Effect.gen(function* () {
  const { source } = yield* Sources;
  const host = yield* TestHost;
  assert(Option.isSome(source));
  const running = yield* Effect.forkScoped(source.value.run(sourceContext([])));
  const latestCodes = Effect.gen(function* () {
    assert.isUndefined(running.pollUnsafe(), "the source keeps running");
    const calls = yield* host.failures;
    const latest = calls.at(-1);
    assert(latest !== undefined, "a poll cycle reported its failures");
    return latest.map(({ code }) => code);
  });
  return {
    source: source.value,
    latestCodes,
    cycles: Effect.map(host.failures, (calls) => calls.length),
  };
});

describe("The github plugin's source with the webhook endpoint", () => {
  it.effect(
    "reports the silence from the poll cycle after ten minutes, and clears it at the cycle after a verified delivery",
    () =>
      Effect.gen(function* () {
        const { source, latestCodes } = yield* runSource;
        assert(Option.isSome(source.delivered));
        yield* TestClock.adjust("9 minutes");
        const quiet = yield* latestCodes;
        assert.deepStrictEqual(quiet, []);

        yield* TestClock.adjust("1 minute");
        const silent = yield* latestCodes;
        assert.deepStrictEqual(silent, [webhookSilent.code]);

        yield* source.delivered.value(ping);
        yield* TestClock.adjust("1 minute");
        const heard = yield* latestCodes;
        assert.deepStrictEqual(heard, []);
      }).pipe(Effect.provide(sourceLayer({ mode: "endpoint", publicUrl })), Effect.scoped),
  );

  it.effect("never reports the silence outside the endpoint mode", () =>
    Effect.gen(function* () {
      for (const webhooks of [{ mode: "off" }, { mode: "deliveries" }] as const) {
        const codes = yield* Effect.gen(function* () {
          const { source, latestCodes, cycles } = yield* runSource;
          assert.isTrue(Option.isNone(source.delivered));
          yield* TestClock.adjust("1 hour");
          return { latest: yield* latestCodes, cycles: yield* cycles };
        }).pipe(Effect.provide(sourceLayer(webhooks)), Effect.scoped);
        // One cycle at the start, then one every minute.
        assert.deepStrictEqual(codes, { latest: [], cycles: 61 }, webhooks.mode);
      }
    }),
  );
});
