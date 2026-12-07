import { BotAccount, BotLogin, BotUserId } from "@usine/core/worker";
import { AppSlug, GitHubApp, Installation, InstallationId } from "@usine/github/github-app";
import { appIdentityLayer } from "@usine/github/identity/app";
import { Effect, Layer } from "effect";

/** The bot account of the test App `usine-test`. */
export const testBotAccount = BotAccount.make({
  login: BotLogin.make("usine-test[bot]"),
  id: BotUserId.make(4242),
});

/** Provides `app` and the App identity that acts as it. */
export const withAppIdentity = <E, R>(app: Layer.Layer<GitHubApp, E, R>) =>
  Layer.fresh(appIdentityLayer).pipe(Layer.provideMerge(app));

/**
 * A `GitHubApp` for the App `usine-test` with bot `usine-test[bot]`, and its App identity, for
 * compositions that only read the installation and the bot account.
 */
export const testAppLayer = withAppIdentity(
  Layer.succeed(GitHubApp)({
    installation: Effect.succeed(
      Installation.make({
        id: InstallationId.make(1),
        accountLogin: "acme",
        appSlug: AppSlug.make("usine-test"),
        workflows: "granted",
        checks: "granted",
      }),
    ),
    botAccount: Effect.succeed(testBotAccount),
    repositories: Effect.die("unused installation repositories"),
    installationToken: Effect.die("the test App mints no installation token"),
    projectAccess: () => Effect.die("the test App reads no project access"),
    installationUrl: Effect.die("unused installation URL"),
    configureWebhook: () => Effect.die("unused webhook configuration"),
    deliveries: () => Effect.die("unused webhook deliveries"),
    workerToken: () => Effect.die("the test App mints no worker token"),
  }),
);
