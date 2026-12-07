import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { ConfigProvider, Effect, Option, Schema } from "effect";
import { identityKind, personalIdentityRefusal } from "../src/github-identity.ts";

const config = (fields: Record<string, Schema.Json>) =>
  Schema.decodeEffect(UsineConfig)({ version: 1, repos: [{ name: "acme/demo" }], ...fields });

describe("identityKind", () => {
  it.effect.each([
    { case: "without the variable", env: {}, expected: "app" },
    { case: "for app", env: { USINE_GITHUB_IDENTITY: "app" }, expected: "app" },
    { case: "for personal", env: { USINE_GITHUB_IDENTITY: "personal" }, expected: "personal" },
  ])("reads USINE_GITHUB_IDENTITY $case", ({ env, expected }) =>
    Effect.gen(function* () {
      const kind = yield* identityKind.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
      );
      assert.strictEqual(kind, expected);
    }),
  );

  it.effect("refuses another value", () =>
    Effect.gen(function* () {
      const error = yield* identityKind.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { USINE_GITHUB_IDENTITY: "user" } }),
        ),
        Effect.flip,
      );
      assert.strictEqual(error.message, "USINE_GITHUB_IDENTITY must be app or personal.");
    }),
  );
});

describe("personalIdentityRefusal", () => {
  it.effect("accepts local workers with webhooks off", () =>
    Effect.gen(function* () {
      const accepted = yield* config({ workers: [{ name: "laptop", kind: "local" }] });
      assert.isTrue(Option.isNone(personalIdentityRefusal(accepted)));
    }),
  );

  it.effect("refuses a worker that isn't local, which would receive the operator's token", () =>
    Effect.gen(function* () {
      const refused = yield* config({
        workers: [{ name: "build", kind: "ssh", destination: "usine@203.0.113.7", root: "/work" }],
      });
      assert.deepStrictEqual(
        personalIdentityRefusal(refused),
        Option.some(
          "USINE_GITHUB_IDENTITY=personal requires every worker to be local, because attempts get your own GitHub token. Worker build is ssh.",
        ),
      );
    }),
  );

  it.effect("refuses webhook hints, which need a GitHub App", () =>
    Effect.gen(function* () {
      const refused = yield* config({ webhooks: { mode: "deliveries" } });
      assert.deepStrictEqual(
        personalIdentityRefusal(refused),
        Option.some(
          "USINE_GITHUB_IDENTITY=personal requires webhooks.mode: off, because webhook hints need a GitHub App.",
        ),
      );
    }),
  );
});
