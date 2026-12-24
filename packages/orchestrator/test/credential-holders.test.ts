import { assert, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { capacityGroupKey, capacityGroupOf } from "@usine/core/attempt";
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

/** Like `behindGateway`, with a machine for each Attempt that gets the Worker's OpenAI key. */
const provisionedBehindGateway = (name: string, slot: string) => {
  const { destination: _destination, ...worker } = behindGateway(name, [slot]);
  return {
    ...worker,
    provisioner: {
      provider: "boxd",
      token_env: "BOXD_API_KEY",
      snapshot: "usine-attempt",
      api_keys: { openai: `${name.toUpperCase()}_OPENAI_API_KEY` },
      tailnet: {
        gateway_address: "100.64.0.1",
        client_id_env: "TS_CLIENT_ID",
        client_secret_env: "TS_CLIENT_SECRET",
      },
    },
  } as const;
};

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
  "shares a capacity group between provisioned Workers only for a model whose provider their Gateway holds",
  () =>
    Effect.gen(function* () {
      const goModel = brain("opencode", "opencode-go/glm-5.3");
      const openaiModel = brain("opencode", "gpt-test");
      const shared: Array<readonly [string, boolean, boolean]> = [];
      for (const slot of ["opencode-go", "openai-responses"]) {
        const { workers } = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [],
          workers: [provisionedBehindGateway("east", slot), provisionedBehindGateway("west", slot)],
        });
        const holderOf = credentialHolderOf(workers);
        const sharesGroup = (model: typeof goModel) =>
          new Set(
            workers.map(({ name }) => capacityGroupKey(capacityGroupOf(model, name, holderOf))),
          ).size === 1;
        shared.push([slot, sharesGroup(goModel), sharesGroup(openaiModel)]);
      }
      // A model of the other provider runs on each Worker's own API key.
      assert.deepStrictEqual(shared, [
        ["opencode-go", true, false],
        ["openai-responses", false, true],
      ]);
    }),
);
