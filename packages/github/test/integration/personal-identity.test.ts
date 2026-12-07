import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { env } from "node:process";
import { Config, Effect, Layer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { GitHubIdentity } from "../../src/identity/identity.ts";
import { personalIdentityLayer, personalTokenLayer } from "../../src/identity/personal.ts";

/**
 * Acts as the operator's `gh` login, or `USINE_GITHUB_TOKEN`, on a repository that the account can
 * push to. Reads only: it writes nothing to GitHub. Records the status of each GitHub answer.
 */
const personal = (statuses: Array<number>) =>
  personalIdentityLayer({ formerApps: [] }).pipe(
    Layer.provide(personalTokenLayer),
    Layer.provide(
      Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, (client) =>
          client.pipe(
            HttpClient.transformResponse(
              Effect.tap((response) => Effect.sync(() => statuses.push(response.status))),
            ),
          ),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
    Layer.provide(NodeServices.layer),
  );

describe("personal identity on GitHub", () => {
  it.effect.skipIf(env.USINE_PERSONAL_IDENTITY_INTEGRATION_REPO === undefined)(
    "reads the account, a repository's push access, and an unchanged account with a 304",
    () =>
      Effect.gen(function* () {
        const name = yield* Config.String("USINE_PERSONAL_IDENTITY_INTEGRATION_REPO");
        const repository = RepositoryName.make(name);
        const statuses: Array<number> = [];
        yield* Effect.gen(function* () {
          const identity = yield* GitHubIdentity;
          const writer = yield* identity.writer;
          assert.strictEqual(writer._tag, "PersonalWriter");
          const [access] = yield* identity.repositoryAccess([repository]);
          assert.strictEqual(access?._tag, "ReachableRepository");
          // The check after 60 seconds sends the same token with the ETag of the account.
          yield* TestClock.adjust("61 seconds");
          yield* identity.token;
        }).pipe(Effect.provide(personal(statuses)));
        assert.deepStrictEqual(statuses, [200, 200, 304]);
      }),
    60_000,
  );
});
