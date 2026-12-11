import { GitHubFacts } from "@usine/github/plugin";
import { PluginSecrets, PluginSettings, SecretId } from "@usine/plugin/host";
import type { SettingsProblem } from "@usine/plugin/settings-check";
import { Effect, Option, Schema } from "effect";
import { webhookSecretMissing, webhooksNeedApp } from "./messages.ts";

/**
 * The secret that verifies the GitHub App's webhook deliveries, which `plugins.github.secrets`
 * maps to the variable that holds it.
 */
export const gitHubWebhookSecret = SecretId.make("webhook_secret");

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
  pollInterval: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      title: "Poll interval",
      description:
        "Seconds between the starts of two GitHub poll cycles, longer under rate-limit backoff.",
      default: 60,
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(60))),
  webhooks: GitHubWebhooks.annotate({
    title: "Webhooks",
    description:
      "Where webhook hints come from: off, deliveries for the GitHub App's delivery history, or endpoint for deliveries at the instance's webhook endpoint, whose public URL is public_url. Polling continues in every mode.",
    default: { mode: "off" },
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ mode: "off" }))),
}).pipe(Schema.encodeKeys({ pollInterval: "poll_interval" }));

export type GitHubSettings = typeof GitHubSettings.Type;

/**
 * Checks the `github` plugin's settings against the instance. Webhook hints need a GitHub App, so
 * a personal identity with `webhooks` other than `off` is a problem at `webhooks.mode`. The
 * endpoint verifies each delivery with the webhook secret, so `endpoint` mode without a value for
 * `webhook_secret`, unmapped or mapped to an unset variable, is a problem at
 * `secrets.webhook_secret`.
 */
export const checkGitHubSettings = Effect.gen(function* () {
  const { webhooks } = yield* PluginSettings<GitHubSettings>();
  const { kind } = yield* GitHubFacts;
  const secrets = yield* PluginSecrets;
  const { mode } = webhooks;
  // The manifest declares the secret, so reading it can't fail.
  const secret = yield* secrets.get(gitHubWebhookSecret).pipe(Effect.orDie);
  const secretSet = Option.isSome(secret);
  yield* Effect.annotateCurrentSpan({ identity: kind, webhooks: mode, webhookSecret: secretSet });
  const problems: Array<SettingsProblem> = [];
  if (kind === "personal" && mode !== "off") {
    yield* Effect.logInfo("Webhook hints need a GitHub App; the settings check found a problem", {
      identity: kind,
      webhooks: mode,
    });
    problems.push({ path: ["webhooks", "mode"], code: webhooksNeedApp.code, data: { mode } });
  }
  if (mode === "endpoint" && !secretSet) {
    yield* Effect.logInfo(
      "The webhook endpoint needs the webhook secret; the settings check found a problem",
      { webhooks: mode },
    );
    problems.push({
      path: ["secrets", gitHubWebhookSecret],
      code: webhookSecretMissing.code,
      data: { mode },
    });
  }
  return problems;
}).pipe(Effect.withSpan("GitHubPlugin.checkSettings"));
