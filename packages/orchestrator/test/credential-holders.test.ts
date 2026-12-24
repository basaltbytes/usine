import { assert, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { Harness, ModelId } from "@usine/core/agent/brain";
import {
  GatewayCredentialHolder,
  SshDestination,
  WorkerCredentialHolder,
  WorkerName,
} from "@usine/core/worker";
import { Effect, Schema } from "effect";
import { credentialHolderOf } from "../src/credential-holders.ts";

const brain = (harness: string, model: string) => ({
  harness: Harness.make(harness),
  model: ModelId.make(model),
});

const own = (worker: string) => WorkerCredentialHolder.make({ worker: WorkerName.make(worker) });

const gateway = GatewayCredentialHolder.make({
  destination: SshDestination.make("usine@gateway"),
});

/** A Worker behind the Gateway, which holds the credentials of the slots `llmProviders`. */
const behindGateway = (name: string, llmProviders: ReadonlyArray<string>) =>
  ({
    name,
    kind: "ssh",
    destination: `${name}.test`,
    root: "/home/user/.usine",
    gateway: {
      domain: "gw.test",
      destination: "usine@gateway",
      admin_token_env: "GATEWAY_TOKEN",
      llm_providers: llmProviders,
    },
  }) as const;

it.effect(
  "gives the Workers behind a Gateway its credential for the providers it lists, and each other Worker its own",
  () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        workers: [
          behindGateway("east", ["anthropic-messages"]),
          behindGateway("west", ["anthropic-messages"]),
          { name: "login", kind: "ssh", destination: "login.test", root: "/home/user/.usine" },
        ],
      });
      const holderOf = credentialHolderOf(config.workers);
      const claude = brain("claude", "claude-test");
      assert.deepStrictEqual(holderOf(WorkerName.make("east"), claude), gateway);
      assert.deepStrictEqual(holderOf(WorkerName.make("west"), claude), gateway);
      // The Gateway doesn't list Codex's provider, so Codex uses each Worker's own login.
      assert.deepStrictEqual(
        holderOf(WorkerName.make("east"), brain("codex", "gpt-test")),
        own("east"),
      );
      assert.deepStrictEqual(holderOf(WorkerName.make("login"), claude), own("login"));
      // A removed Worker whose Attempts still end holds its own credential.
      assert.deepStrictEqual(holderOf(WorkerName.make("removed"), claude), own("removed"));
    }),
);

it.effect(
  "gives a harness of two providers the Gateway's credential only for a model of the provider that it holds",
  () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        workers: [
          behindGateway("go", ["opencode-go"]),
          behindGateway("openai", ["openai-responses"]),
        ],
      });
      const holderOf = credentialHolderOf(config.workers);
      const goModel = brain("opencode", "opencode-go/glm-5.3");
      const openaiModel = brain("opencode", "gpt-test");
      assert.deepStrictEqual(holderOf(WorkerName.make("go"), goModel), gateway);
      assert.deepStrictEqual(holderOf(WorkerName.make("go"), openaiModel), own("go"));
      assert.deepStrictEqual(holderOf(WorkerName.make("openai"), goModel), own("openai"));
      assert.deepStrictEqual(holderOf(WorkerName.make("openai"), openaiModel), gateway);
    }),
);
