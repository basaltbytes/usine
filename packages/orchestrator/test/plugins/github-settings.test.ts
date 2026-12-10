import { assert, describe, it } from "@effect/vitest";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { GitHubFacts } from "@usine/github/plugin";
import { MessageCode } from "@usine/core/message";
import { testHost } from "@usine/plugin/testing";
import { Effect, Option } from "effect";
import { gitHubPlugin } from "../../src/plugins/bundled/github/plugin.ts";
import type { GitHubSettings } from "../../src/plugins/bundled/github/settings.ts";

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

describe("The github plugin's settings check", () => {
  it.effect("returns one problem at webhooks.mode for webhooks with a personal identity", () =>
    Effect.gen(function* () {
      const problems = yield* check("personal", "endpoint");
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
      const endpoint = yield* check("app", "endpoint");
      const deliveries = yield* check("app", "deliveries");
      const off = yield* check("personal", "off");
      assert.deepStrictEqual([endpoint, deliveries, off], [[], [], []]);
    }),
  );
});
