import { GitHubFacts } from "@usine/github/plugin";
import { PluginSettings } from "@usine/plugin/host";
import type { SettingsProblem } from "@usine/plugin/settings-check";
import { Effect, Schema } from "effect";
import { webhooksNeedApp } from "./messages.ts";

/**
 * Where the `github` plugin's early-poll hints come from: `off`, the GitHub App's delivery history
 * (`deliveries`), or deliveries at the instance's webhook endpoint (`endpoint`), whose public URL
 * the plugin sets as the App's webhook URL. Polling continues in every mode.
 */
export const GitHubWebhooks = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("off") }),
  Schema.Struct({ mode: Schema.Literal("deliveries") }),
  Schema.Struct({
    mode: Schema.Literal("endpoint"),
    /** The public URL that GitHub delivers to; the plugin's route is `/webhooks/github` on it. */
    publicUrl: Schema.URLFromString,
  }).pipe(Schema.encodeKeys({ publicUrl: "public_url" })),
]);

export type GitHubWebhooks = typeof GitHubWebhooks.Type;

/**
 * The settings of the `github` plugin, under `plugins.github`: how often it polls, in seconds,
 * 60 by default, and where webhook hints come from, `off` by default.
 */
export const GitHubSettings = Schema.Struct({
  pollInterval: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(60)),
  ),
  webhooks: GitHubWebhooks.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ mode: "off" }))),
}).pipe(Schema.encodeKeys({ pollInterval: "poll_interval" }));

export type GitHubSettings = typeof GitHubSettings.Type;

/**
 * Checks the `github` plugin's settings against the instance's GitHub identity: webhook hints
 * need a GitHub App, so a personal identity with `webhooks` other than `off` is one problem at
 * `webhooks.mode`.
 */
export const checkGitHubSettings = Effect.gen(function* () {
  const { webhooks } = yield* PluginSettings<GitHubSettings>();
  const { kind } = yield* GitHubFacts;
  const { mode } = webhooks;
  yield* Effect.annotateCurrentSpan({ identity: kind, webhooks: mode });
  if (kind !== "personal" || mode === "off") {
    return [] satisfies ReadonlyArray<SettingsProblem>;
  }
  yield* Effect.logInfo("Webhook hints need a GitHub App; the settings check found a problem", {
    identity: kind,
    webhooks: mode,
  });
  return [
    { path: ["webhooks", "mode"], code: webhooksNeedApp.code, data: { mode } },
  ] satisfies ReadonlyArray<SettingsProblem>;
}).pipe(Effect.withSpan("GitHubPlugin.checkSettings"));
