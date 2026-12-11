import { assert, describe, it } from "@effect/vitest";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { GitHubFacts } from "@usine/github/plugin";
import { MessageCode } from "@usine/core/message";
import type { SecretId } from "@usine/plugin/host";
import { testHost } from "@usine/plugin/testing";
import { Effect, Option } from "effect";
import { gitHubPlugin } from "../src/plugin.ts";
import { type GitHubSettings, gitHubWebhookSecret } from "../src/settings.ts";

/** The value of the webhook secret, as its mapped variable holds it. */
const withSecret: ReadonlyMap<SecretId, string> = new Map([[gitHubWebhookSecret, "secret"]]);

/**
 * Runs the `github` plugin's settings check for `webhooks` with an identity of `kind` and the
 * values of `secrets`, by default the webhook secret.
 */
const check = (
  kind: GitHubIdentityKind,
  webhooks: GitHubSettings["webhooks"],
  secrets: ReadonlyMap<SecretId, string> = withSecret,
) =>
  Option.match(gitHubPlugin.checkSettings, {
    onNone: () => Effect.die("the github plugin checks its settings"),
    onSome: (checkSettings) =>
      checkSettings.pipe(
        Effect.provide(
          testHost(gitHubPlugin, { settings: { pollInterval: 60, webhooks }, secrets }),
        ),
        Effect.provideService(GitHubFacts, { kind }),
      ),
  });

const secretMissing = {
  path: ["secrets", "webhook_secret"],
  code: MessageCode.make("github.webhook_secret_missing"),
  data: { mode: "endpoint" },
};

const endpoint: GitHubSettings["webhooks"] = {
  mode: "endpoint",
  publicUrl: new URL("https://usine.example.com"),
};

describe("The github plugin's settings check", () => {
  it.effect("returns one problem at webhooks.mode for webhooks with a personal identity", () =>
    Effect.gen(function* () {
      const problems = yield* check("personal", endpoint);
      assert.deepStrictEqual(problems, [
        {
          path: ["webhooks", "mode"],
          code: MessageCode.make("github.webhooks_need_app"),
          data: { mode: "endpoint" },
        },
      ]);
    }),
  );

  it.effect("returns none with a GitHub App, or with webhooks off", () =>
    Effect.gen(function* () {
      const app = yield* check("app", endpoint);
      const deliveries = yield* check("app", { mode: "deliveries" });
      const off = yield* check("personal", { mode: "off" });
      assert.deepStrictEqual([app, deliveries, off], [[], [], []]);
    }),
  );

  it.effect(
    "returns one problem at secrets.webhook_secret for the endpoint without the webhook secret",
    () =>
      Effect.gen(function* () {
        const app = yield* check("app", endpoint, new Map());
        assert.deepStrictEqual(app, [secretMissing]);
        const personal = yield* check("personal", endpoint, new Map());
        assert.deepStrictEqual(personal, [
          {
            path: ["webhooks", "mode"],
            code: MessageCode.make("github.webhooks_need_app"),
            data: { mode: "endpoint" },
          },
          secretMissing,
        ]);
      }),
  );

  it.effect("doesn't need the webhook secret outside the endpoint mode", () =>
    Effect.gen(function* () {
      const deliveries = yield* check("app", { mode: "deliveries" }, new Map());
      const off = yield* check("app", { mode: "off" }, new Map());
      assert.deepStrictEqual([deliveries, off], [[], []]);
    }),
  );
});
