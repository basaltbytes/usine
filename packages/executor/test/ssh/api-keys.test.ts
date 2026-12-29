// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import {
  CapabilityProfile,
  catalog,
  HarnessCatalog,
  HarnessDescriptor,
} from "@usine/agents/harness";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { anthropic, openai, opencodeGo } from "@usine/core/agent/provider";
import { Array as Arr, Option, Redacted } from "effect";
import { machineCredentialRoute, provisionedApiKey } from "../../src/ssh/api-keys.ts";
import type { SshWorkerAddress } from "../../src/ssh/model.ts";
import { gatewayAddress } from "./gateway/support.ts";
import { boxdSettings, hetznerSettings } from "./provisioner/support.ts";

const OPENAI_KEY = "sk-proj-openai-for-api-key-tests";
const GO_KEY = "go-key-for-api-key-tests";

const opencodeBrain = (model: string) =>
  BrainSpec.make({
    harness: Harness.make("opencode"),
    model: ModelId.make(model),
    effort: Effort.make("low"),
  });

/** A provisioned Worker whose provisioner sets `apiKeys`, behind a Gateway that holds `llmProviders`. */
const provisioned = (
  apiKeys: Readonly<Record<string, string>>,
  llmProviders: Option.Option<ReadonlyArray<string>> = Option.none(),
) => {
  const behind = gatewayAddress({ llmProviders: Option.getOrElse(llmProviders, () => []) });
  const address: SshWorkerAddress = {
    ...behind,
    gateway: Option.isSome(llmProviders) ? behind.gateway : Option.none(),
    machine: {
      _tag: "Provisioned",
      provisioner: hetznerSettings({
        apiKeys: Object.fromEntries(
          Object.entries(apiKeys).map(([id, key]) => [id, Redacted.make(key)]),
        ),
      }),
    },
  };
  return {
    address,
    gateway: Option.map(address.gateway, (settings) => ({
      settings: { ...settings, egress: "proxy" as const },
    })),
  };
};

/** The provider and key that an Attempt of `brain` on `worker` gets, if any. */
const keyOf = (worker: ReturnType<typeof provisioned>, brain: BrainSpec) =>
  Option.map(provisionedApiKey(catalog, worker, brain), ({ provider, key }) => [
    provider.id,
    Redacted.value(key),
  ]);

describe("provisioned attempt API keys", () => {
  it("gives an OpenCode attempt no OpenCode Go key, which only the gateway reaches", () => {
    const goOnly = provisioned({ [opencodeGo.id]: GO_KEY });
    for (const model of ["gpt-test", "opencode-go/glm-5.3"]) {
      assert.deepStrictEqual(keyOf(goOnly, opencodeBrain(model)), Option.none());
      assert.strictEqual(machineCredentialRoute(catalog, goOnly, opencodeBrain(model)), "api-key");
    }
    const both = provisioned({ [openai.id]: OPENAI_KEY, [opencodeGo.id]: GO_KEY });
    assert.deepStrictEqual(
      keyOf(both, opencodeBrain("gpt-test")),
      Option.some([openai.id, OPENAI_KEY]),
    );
    assert.deepStrictEqual(keyOf(both, opencodeBrain("opencode-go/glm-5.3")), Option.none());
  });

  it("chooses the route of the model's provider, not of the harness's first provider that the gateway holds", () => {
    // The gateway holds only the plan's slot, so an OpenAI model gets the provisioner's key.
    const goSlot = provisioned({ [openai.id]: OPENAI_KEY }, Option.some([opencodeGo.slot]));
    assert.deepStrictEqual(
      keyOf(goSlot, opencodeBrain("gpt-test")),
      Option.some([openai.id, OPENAI_KEY]),
    );
    assert.strictEqual(
      machineCredentialRoute(catalog, goSlot, opencodeBrain("gpt-test")),
      "api-key",
    );
    assert.strictEqual(
      machineCredentialRoute(catalog, goSlot, opencodeBrain("opencode-go/glm-5.3")),
      "gateway",
    );
    // The gateway holds only OpenAI's slot, so a Go model has no credential on the worker.
    const openaiSlot = provisioned({ [openai.id]: OPENAI_KEY }, Option.some([openai.slot]));
    assert.strictEqual(
      machineCredentialRoute(catalog, openaiSlot, opencodeBrain("gpt-test")),
      "gateway",
    );
    assert.deepStrictEqual(keyOf(openaiSlot, opencodeBrain("opencode-go/glm-5.3")), Option.none());
    assert.strictEqual(
      machineCredentialRoute(catalog, openaiSlot, opencodeBrain("opencode-go/glm-5.3")),
      "api-key",
    );
  });

  it("never falls back to host-login on provisioned boxd workers unless managedSignIns is true and the harness supports host-login", () => {
    const claudeBrain = BrainSpec.make({
      harness: Harness.make("claude"),
      model: ModelId.make("claude-sonnet-4-6"),
      effort: Effort.make("medium"),
    });
    const codexBrain = BrainSpec.make({
      harness: Harness.make("codex"),
      model: ModelId.make("gpt-5.6-sol"),
      effort: Effort.make("medium"),
    });
    const antigravityBrain = BrainSpec.make({
      harness: Harness.make("antigravity"),
      model: ModelId.make("gemini-3.1-pro"),
      effort: Effort.make("medium"),
    });
    const boxdWorker = (
      overrides: Parameters<typeof boxdSettings>[0],
      llmProviders: Option.Option<ReadonlyArray<string>> = Option.none(),
    ) => {
      const behind = gatewayAddress({ llmProviders: Option.getOrElse(llmProviders, () => []) });
      const address: SshWorkerAddress = {
        ...behind,
        gateway: Option.isSome(llmProviders) ? behind.gateway : Option.none(),
        machine: {
          _tag: "Provisioned",
          provisioner: boxdSettings({ apiKeys: {}, ...overrides }),
        },
      };
      return {
        address,
        gateway: Option.map(address.gateway, (settings) => ({
          settings: { ...settings, egress: "direct" as const },
        })),
      };
    };

    // Non-isolated boxd with managedSignIns: false MUST NOT select host-login.
    const unmanaged = boxdWorker({ isolated: false, managedSignIns: false });
    for (const brain of [claudeBrain, codexBrain, antigravityBrain, opencodeBrain("gpt-test")]) {
      assert.strictEqual(machineCredentialRoute(catalog, unmanaged, brain), "api-key");
    }

    // Antigravity's managed sign-in holds a refresh token, which must not reach a container, and
    // OpenCode has no login. Neither may select host-login.
    const managed = boxdWorker({ isolated: false, managedSignIns: true });
    for (const brain of [claudeBrain, codexBrain]) {
      assert.strictEqual(machineCredentialRoute(catalog, managed, brain), "host-login");
    }
    for (const brain of [antigravityBrain, opencodeBrain("gpt-test")]) {
      assert.strictEqual(machineCredentialRoute(catalog, managed, brain), "api-key");
    }

    // A harness that logs in only outside containers keeps the api-key route.
    const claude = Option.getOrThrow(catalog.get(claudeBrain.harness));
    const localLogin = HarnessCatalog.make({
      descriptors: [
        HarnessDescriptor.make({
          ...claude,
          capabilities: Arr.map(claude.capabilities, (profile) =>
            profile.credentials.includes("host-login") && profile.placements.includes("container")
              ? CapabilityProfile.make({ ...profile, placements: ["local"] })
              : profile,
          ),
        }),
      ],
    });
    assert.strictEqual(machineCredentialRoute(localLogin, managed, claudeBrain), "api-key");

    const mixed = boxdWorker(
      {
        isolated: false,
        managedSignIns: true,
        apiKeys: { [openai.id]: Redacted.make(OPENAI_KEY) },
      },
      Option.some([anthropic.slot]),
    );
    assert.strictEqual(machineCredentialRoute(catalog, mixed, claudeBrain), "gateway");
    assert.strictEqual(machineCredentialRoute(catalog, mixed, codexBrain), "api-key");
  });
});
