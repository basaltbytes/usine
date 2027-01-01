// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { catalog } from "@usine/agents/harness";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { anthropic, google, openai, opencodeGo } from "@usine/core/agent/provider";
import { Option, Redacted } from "effect";
import { machineCredentialRoute, provisionedApiKey } from "../../src/ssh/api-keys.ts";
import type { SshWorkerAddress } from "../../src/ssh/model.ts";
import { gatewayAddress } from "./gateway/support.ts";
import { boxdSettings, hetznerSettings } from "./provisioner/support.ts";

const OPENAI_KEY = "sk-proj-openai-for-api-key-tests";

const opencodeBrain = (model: string) =>
  BrainSpec.make({
    harness: Harness.make("opencode"),
    model: ModelId.make(model),
    options: { effort: Effort.make("low") },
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
      options: { effort: Effort.make("medium") },
    });
    const codexBrain = BrainSpec.make({
      harness: Harness.make("codex"),
      model: ModelId.make("gpt-5.6-sol"),
      options: { effort: Effort.make("medium") },
    });
    const antigravityBrain = BrainSpec.make({
      harness: Harness.make("antigravity"),
      model: ModelId.make("gemini-3.1-pro"),
      options: { effort: Effort.make("medium") },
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

    // OpenCode has no login of its own, so it must not select host-login.
    const managed = boxdWorker({ isolated: false, managedSignIns: true });
    for (const brain of [claudeBrain, codexBrain, antigravityBrain]) {
      assert.strictEqual(machineCredentialRoute(catalog, managed, brain), "host-login");
    }
    assert.strictEqual(
      machineCredentialRoute(catalog, managed, opencodeBrain("gpt-test")),
      "api-key",
    );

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
    // A Google slot or key keeps the refresh token out of Antigravity's container.
    const googleSlot = boxdWorker(
      { isolated: false, managedSignIns: true },
      Option.some([google.slot]),
    );
    assert.strictEqual(machineCredentialRoute(catalog, googleSlot, antigravityBrain), "gateway");
    const googleKey = boxdWorker({
      isolated: false,
      managedSignIns: true,
      apiKeys: { [google.id]: Redacted.make("google-key-for-tests") },
    });
    assert.strictEqual(machineCredentialRoute(catalog, googleKey, antigravityBrain), "api-key");
  });
});
