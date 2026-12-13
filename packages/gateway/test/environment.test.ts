// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { anthropic, CredentialUpstream, modelProviders, openai } from "@usine/core/agent/provider";
import { ConfigProvider, Effect, FileSystem, Option, Redacted, Result, Schema } from "effect";
import { ApiKey, ChatGptLogin, LlmProvider } from "../src/llm/llm.ts";
import { llmProviders } from "../src/node/environment.ts";
import { authFileText } from "./fixtures.ts";

/** Values of an upstream variable that send a credential over plain HTTP to another host. */
const REJECTED = [
  "http://evil.test",
  "http://127.0.0.1.evil.test",
  "http://localhost@evil.test",
  "http://localhost:99999",
  "http://evillocalhost",
  "http://notlocalhost:8080",
  "http://127.0.0.999",
];

/** Values of an upstream variable that keep a credential on HTTPS or on the gateway's own host. */
const ACCEPTED = [
  "https://evil.test",
  "http://localhost:8080",
  "http://[::1]:8080",
  "http://127.0.0.1:8080",
  "http://127.255.255.255:8080/v1",
];

/**
 * Returns the upstream that `llmProviders` reads for `slot` from `env`, or the message of the
 * configuration error that it fails with.
 */
const upstreamOf = (slot: string, env: Readonly<Record<string, string>>) =>
  llmProviders(modelProviders).pipe(
    Effect.map((providers) =>
      Option.getOrElse(
        Option.flatMap(Option.fromNullishOr(providers[slot]), ({ upstream }) => upstream),
        () => "none",
      ),
    ),
    Effect.catchTag("ConfigError", ({ message }) => Effect.succeed(`refused: ${message}`)),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
  );

/** Decodes a provider whose upstream is `upstream`, as settings built outside the environment are. */
const decodedProvider = (upstream: string) =>
  Schema.decodeResult(LlmProvider)({
    _tag: "LlmProvider",
    upstream: Option.some(upstream),
    credential: ApiKey.make({ key: Redacted.make("sk-ant-api03-keyForSchemaTests") }),
  });

/** Decodes a ChatGPT login whose token endpoint is `tokenUrl`. */
const decodedLogin = (tokenUrl: string) =>
  Schema.decodeResult(ChatGptLogin)({
    _tag: "ChatGptLogin",
    authFile: "/var/lib/usine-gateway/auth.json",
    tokenUrl,
  });

describe("a credential upstream", () => {
  it.each(REJECTED)(
    "%s can't be the upstream of a provider or a ChatGPT login from any settings source",
    (value) => {
      const failures = [
        Result.getFailure(decodedProvider(value)),
        Result.getFailure(decodedLogin(value)),
      ];
      for (const failure of failures)
        assert.include(
          Option.match(failure, { onNone: () => "decoded", onSome: String }),
          "http:// to a loopback host",
        );
    },
  );

  it.each(ACCEPTED)("%s is the upstream of a provider and a ChatGPT login", (value) => {
    assert.deepStrictEqual(
      Result.map(decodedProvider(value), ({ upstream }) => upstream),
      Result.succeed(Option.some(CredentialUpstream.make(value))),
    );
    assert.deepStrictEqual(
      Result.map(decodedLogin(value), ({ tokenUrl }) => tokenUrl),
      Result.succeed(CredentialUpstream.make(value)),
    );
  });
});

describe("the gateway's upstream variables", () => {
  it.effect.each([
    ...REJECTED.map((value) => ({ value, accepted: false })),
    ...ACCEPTED.map((value) => ({ value, accepted: true })),
  ])("USINE_GATEWAY_ANTHROPIC_UPSTREAM=$value is accepted: $accepted", ({ value, accepted }) =>
    Effect.gen(function* () {
      const upstream = yield* upstreamOf(anthropic.slot, {
        ANTHROPIC_API_KEY: "sk-ant-api03-keyForEnvironmentTests",
        USINE_GATEWAY_ANTHROPIC_UPSTREAM: value,
      });

      if (accepted) assert.strictEqual(upstream, value);
      else {
        assert.include(upstream, "refused: ");
        assert.include(upstream, "USINE_GATEWAY_ANTHROPIC_UPSTREAM");
        assert.notInclude(upstream, value);
      }
    }),
  );

  it.effect.each([
    ...REJECTED.map((value) => ({ value, accepted: false })),
    ...ACCEPTED.map((value) => ({ value, accepted: true })),
  ])(
    "USINE_GATEWAY_CHATGPT_UPSTREAM=$value with a ChatGPT login is accepted: $accepted",
    ({ value, accepted }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "usine-gateway-environment-",
        });
        const authFile = `${directory}/auth.json`;
        yield* fileSystem.writeFileString(
          authFile,
          authFileText({ access: "chatgpt-access", refresh: "chatgpt-refresh" }),
        );
        const upstream = yield* upstreamOf(openai.slot, {
          USINE_GATEWAY_CHATGPT_AUTH_FILE: authFile,
          USINE_GATEWAY_CHATGPT_UPSTREAM: value,
        });

        if (accepted) assert.strictEqual(upstream, value);
        else {
          assert.include(upstream, "refused: ");
          assert.include(upstream, "USINE_GATEWAY_CHATGPT_UPSTREAM");
          assert.notInclude(upstream, value);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
