import { jsonKey } from "@usine/core/json-key";
import { WriterAccount, BotLogin, WriterAccountId } from "@usine/core/worker";
import { AppSlug, GitHubApp, Installation, InstallationId } from "@usine/github/github-app";
import { GitHubIdentity } from "@usine/github/identity";
import { appIdentityLayer } from "@usine/github/identity/app";
import { PersonalToken, personalIdentityLayer } from "@usine/github/identity/personal";
import { Effect, Layer, Option, Redacted } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

/** The bot account of the test App `usine-test`. */
export const testWriterAccount = WriterAccount.make({
  login: BotLogin.make("usine-test[bot]"),
  id: WriterAccountId.make(4242),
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
        statuses: "granted",
        checks: "granted",
      }),
    ),
    botAccount: Effect.succeed(testWriterAccount),
    repositories: Effect.die("unused installation repositories"),
    installationToken: Effect.die("the test App mints no installation token"),
    projectAccess: () => Effect.die("the test App reads no project access"),
    installationUrl: Effect.die("unused installation URL"),
    configureWebhook: () => Effect.die("unused webhook configuration"),
    deliveries: () => Effect.die("unused webhook deliveries"),
    workerToken: () => Effect.die("the test App mints no worker token"),
  }),
);

/** A GitHub identity that is the App, for compositions that read only its kind. */
export const appIdentityKind = Layer.mock(GitHubIdentity)({ kind: "app" });

/** The fake token of `testPersonalIdentity`. */
export const PERSONAL_TOKEN = "gho_operator-test-token";

/**
 * A personal identity that acts as `octocat` (user ID 583231) with `PERSONAL_TOKEN`, over a GitHub
 * where octocat can push to every repository. `requests` lists the path of each GitHub request.
 */
export const testPersonalIdentity = () => {
  const requests: Array<string> = [];
  const github = HttpClient.make((request) =>
    Effect.sync(() => {
      const path = new URL(request.url).pathname;
      requests.push(path);
      const body =
        path === "/user"
          ? { login: "octocat", id: 583231, type: "User" }
          : { id: 1, permissions: { push: true } };
      return HttpClientResponse.fromWeb(
        request,
        new Response(jsonKey(body), {
          headers: { "content-type": "application/json", "x-oauth-scopes": "repo, workflow" },
        }),
      );
    }),
  );
  const layer = personalIdentityLayer({ formerApps: [] }).pipe(
    Layer.provide(
      Layer.succeed(PersonalToken)({
        source: "gh",
        ghVariable: Option.none(),
        read: Effect.sync(() => Redacted.make(PERSONAL_TOKEN)),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, github)),
    Layer.orDie,
  );
  return { layer, requests };
};
