import { GitHubFacts } from "@usine/github/plugin";
import { PluginSettings } from "@usine/plugin/host";
import type { SettingsProblem } from "@usine/plugin/settings-check";
import { Effect, Schema } from "effect";
import { webhooksNeedApp } from "./messages.ts";

/**
 * The settings of the `github` plugin: how often it polls, in seconds, and where webhook hints
 * come from. Until #1639 stores plugin settings, the server gives it `settings.poll_interval` and
 * `webhooks.mode`.
 */
export const GitHubSettings = Schema.Struct({
  pollInterval: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  webhooks: Schema.Literals(["off", "deliveries", "endpoint"]),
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
  yield* Effect.annotateCurrentSpan({ identity: kind, webhooks });
  if (kind !== "personal" || webhooks === "off") {
    return [] satisfies ReadonlyArray<SettingsProblem>;
  }
  yield* Effect.logInfo("Webhook hints need a GitHub App; the settings check found a problem", {
    identity: kind,
    webhooks,
  });
  return [
    { path: ["webhooks", "mode"], code: webhooksNeedApp.code, data: { mode: webhooks } },
  ] satisfies ReadonlyArray<SettingsProblem>;
}).pipe(Effect.withSpan("GitHubPlugin.checkSettings"));
