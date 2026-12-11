import { assert, describe, it } from "@effect/vitest";
import type { PluginGitHubApp } from "@usine/github/plugin";
import { PluginSettings } from "@usine/plugin/host";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { webhookSilent } from "../src/messages.ts";
import type { GitHubSettings } from "../src/settings.ts";
import { WebhookEndpoint } from "../src/webhook-endpoint.ts";
import { fakePluginGitHub } from "./support.ts";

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
