import { assert, describe, it } from "@effect/vitest";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { GitHubFacts } from "@usine/github/plugin";
import { MessageCode } from "@usine/core/message";
import { testHost } from "@usine/plugin/testing";
import { Effect, Option } from "effect";
import { gitHubPlugin } from "../src/plugin.ts";
import type { GitHubSettings } from "../src/settings.ts";

/** Runs the `github` plugin's settings check for `webhooks` with an identity of `kind`. */
const check = (kind: GitHubIdentityKind, webhooks: GitHubSettings["webhooks"]) =>
  Option.match(gitHubPlugin.checkSettings, {
    onNone: () => Effect.die("the github plugin checks its settings"),
    onSome: (checkSettings) =>
      checkSettings.pipe(
        Effect.provide(testHost(gitHubPlugin, { settings: { pollInterval: 60, webhooks } })),
        Effect.provideService(GitHubFacts, { kind }),
      ),
  });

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
});
