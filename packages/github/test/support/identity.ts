import { WriterAccount, BotLogin, WriterAccountId } from "@usine/core/worker";
import { Effect, Layer, Redacted } from "effect";
import { AppWriter, CheckRunAccess, GitHubIdentity } from "../../src/identity/identity.ts";
import { AppSlug } from "../../src/installation.ts";

/**
 * A `GitHubIdentity` that signs requests with `token` and owns the check runs of `ownApps`, with the
 * writer `usine-test[bot]`. It reads no repository access and mints no Attempt token.
 */
export const testIdentityLayer = (
  options: {
    readonly token?: string;
    readonly post?: CheckRunAccess["post"];
    readonly ownApps?: ReadonlyArray<string>;
  } = {},
) =>
  Layer.succeed(GitHubIdentity)({
    kind: "app",
    token: Effect.succeed({ value: Redacted.make(options.token ?? "test-identity-token") }),
    writer: Effect.succeed(
      AppWriter.make({
        slug: AppSlug.make("usine-test"),
        account: WriterAccount.make({
          login: BotLogin.make("usine-test[bot]"),
          id: WriterAccountId.make(1),
        }),
      }),
    ),
    checkRuns: Effect.succeed(
      CheckRunAccess.make({
        post: options.post ?? "granted",
        ownApps: (options.ownApps ?? ["usine-test"]).map((slug) => AppSlug.make(slug)),
      }),
    ),
    repositories: Effect.die("the test identity lists no repositories"),
    repositoryAccess: () => Effect.die("the test identity reads no repository access"),
    repositoryToken: () => Effect.die("the test identity mints no Attempt token"),
  });
