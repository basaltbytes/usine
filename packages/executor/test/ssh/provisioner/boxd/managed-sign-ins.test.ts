// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { anthropic, CredentialUpstream, openai } from "@usine/core/agent/provider";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessReady } from "@usine/core/agent/capability";
import { AnthropicSubscriptionToken, LlmProvider } from "@usine/gateway";
import { Effect, Option, Redacted } from "effect";
import { Executor, WorkerMachines } from "../../../../src/executor.ts";
import type { SshWorkerAddress } from "../../../../src/ssh/model.ts";
import { harnessesLive } from "@usine/agents/harness/node";
import { completes } from "@usine/durable/testing";
import { fakeGateway, gatewayAddress } from "../../gateway/support.ts";
import { fakeMachine, request, TEST_AGENT, WORKER } from "../../support.ts";
import { fakeProviders } from "../fake-providers.ts";
import { boxdAddress, gatewayRuntimeOf, MACHINE_RUN, runtimeOf, sink } from "../fixtures.ts";
import { boxdSettings } from "../support.ts";

const OPENAI_KEY = "sk-proj-openai-for-boxd-managed-tests";

const codexBrain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: Effort.make("high"),
});

const antigravityBrain = BrainSpec.make({
  harness: Harness.make("antigravity"),
  model: ModelId.make("gemini-3.1-pro"),
  effort: Effort.make("medium"),
});

const opencodeBrain = BrainSpec.make({
  harness: Harness.make("opencode"),
  model: ModelId.make("gpt-test"),
  effort: Effort.make("low"),
});

describe("boxd managed sign-ins", () => {
  it.live(
    "allows host-login preflight and mounts harness login files in containers on a private boxd worker with managedSignIns: true",
    () => {
      const machine = fakeMachine();
      machine.state.docker = "running";
      machine.state.homeFiles.add(".claude/.credentials.json").add(".claude.json");
      machine.state.homeFiles.add(".codex/auth.json").add(".codex/config.toml");
      machine.state.homeFiles.add(".gemini/antigravity-cli/settings.json");
      const providers = fakeProviders();
      const managedBoxdAddress: SshWorkerAddress = {
        ...boxdAddress,
        machine: {
          _tag: "Provisioned",
          provisioner: boxdSettings({
            isolated: false,
            managedSignIns: true,
            apiKeys: {},
          }),
        },
      };
      const unmanagedBoxdAddress: SshWorkerAddress = {
        ...boxdAddress,
        machine: {
          _tag: "Provisioned",
          provisioner: boxdSettings({
            isolated: false,
            managedSignIns: false,
            apiKeys: {},
          }),
        },
      };
      const keyedManagedBoxdAddress: SshWorkerAddress = {
        ...managedBoxdAddress,
        machine: {
          _tag: "Provisioned",
          provisioner: boxdSettings({
            isolated: false,
            managedSignIns: true,
            apiKeys: { [openai.id]: Redacted.make(OPENAI_KEY) },
          }),
        },
      };
      return Effect.gen(function* () {
        // Without managedSignIns, a non-isolated boxd worker with no api_keys or gateway fails preflight.
        const unmanaged = yield* Effect.gen(function* () {
          const executor = yield* Executor;
          return yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1).pipe(Effect.flip);
        }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, unmanagedBoxdAddress)));
        assert(unmanaged._tag === "WorkerCapabilityError");
        assert.strictEqual(unmanaged.capability, "harness-login");

        // With managedSignIns: true and no api_keys/gateway, Claude, Codex, and Antigravity pass
        // preflight and mount their host-login files in preflight and attempt containers.
        // OpenCode (no host-login route) fails with harness-login pointing at provisioner.api_keys.openai.
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const machines = yield* WorkerMachines;
          yield* executor.preflight(WORKER, [TEST_AGENT.brain, codexBrain, antigravityBrain], 1);
          const opencodeRefused = yield* executor
            .preflight(WORKER, [opencodeBrain], 1)
            .pipe(Effect.flip);
          assert(opencodeRefused._tag === "WorkerCapabilityError");
          assert.strictEqual(opencodeRefused.capability, "harness-login");
          assert.include(opencodeRefused.message, "provisioner.api_keys.openai");

          const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
            TEST_AGENT.brain,
          ]);
          const preflightRun = machine.state.calls.find(
            ({ line }) =>
              line.startsWith("exec 'docker' 'run' ") && line.includes("'usine-preflight-"),
          );
          assert(preflightRun !== undefined, "the machine check ran in a container");
          assert.include(preflightRun.line, ".claude/.credentials.json");
          assert.include(preflightRun.line, ".claude.json");

          const prepared = yield* executor.prepare(request);
          yield* prepared.launch(sink);
          const attemptRun = machine.state.calls.find(
            ({ line }) =>
              line.startsWith("exec 'docker' 'run' ") &&
              line.includes("'usine-remote-run_execute_1'"),
          );
          assert(attemptRun !== undefined, "the Attempt ran in a container");
          assert.include(attemptRun.line, ".claude/.credentials.json");
          assert.include(attemptRun.line, ".claude.json");
          assert.notInclude(attemptRun.input, "ANTHROPIC_API_KEY=");
          yield* machines.release(grant.hold);
        }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, managedBoxdAddress)));

        // Codex and Antigravity also mount their host-login files in the preflight container.
        machine.state.calls.length = 0;
        yield* Effect.gen(function* () {
          const machines = yield* WorkerMachines;
          const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
            codexBrain,
            antigravityBrain,
          ]);
          const preflightRun = machine.state.calls.find(
            ({ line }) =>
              line.startsWith("exec 'docker' 'run' ") && line.includes("'usine-preflight-"),
          );
          assert(preflightRun !== undefined, "the machine check ran in a container");
          assert.include(preflightRun.line, ".codex/auth.json");
          assert.include(preflightRun.line, ".codex/config.toml");
          assert.include(preflightRun.line, ".gemini/antigravity-cli/settings.json");
          yield* machines.release(grant.hold);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            runtimeOf(machine, providers, managedBoxdAddress, {
              harnessReadiness: () => (spec) =>
                Effect.succeed(HarnessReady.make({ harness: spec.harness })),
            }),
          ),
        );

        // OpenCode is admitted on a managedSignIns: true worker when provisioner.api_keys.openai is set.
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          yield* executor.preflight(WORKER, [TEST_AGENT.brain, opencodeBrain], 1);
        }).pipe(
          Effect.scoped,
          Effect.provide(runtimeOf(machine, providers, keyedManagedBoxdAddress)),
        );
      });
    },
  );

  it.live(
    "omits host-login mounts for gateway-served harnesses while mounting host-login files for non-gateway harnesses on the same managedSignIns: true boxd worker",
    () => {
      const machine = fakeMachine();
      machine.state.docker = "running";
      machine.state.homeFiles.add(".claude/.credentials.json").add(".claude.json");
      machine.state.homeFiles.add(".codex/auth.json").add(".codex/config.toml");
      const providers = fakeProviders();
      const gateway = fakeGateway(machine, {
        [anthropic.slot]: LlmProvider.make({
          upstream: Option.some(CredentialUpstream.make("https://api.anthropic.com")),
          credential: AnthropicSubscriptionToken.make({
            token: Redacted.make("sk-ant-oat01-test"),
          }),
        }),
      });
      const mixedGatewayBoxdAddress: SshWorkerAddress = {
        ...gatewayAddress({ llmProviders: [anthropic.slot] }),
        root: boxdAddress.root,
        port: Option.none(),
        identityFile: Option.none(),
        machine: {
          _tag: "Provisioned",
          provisioner: boxdSettings({
            isolated: false,
            managedSignIns: true,
            apiKeys: {},
          }),
        },
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        yield* executor.preflight(WORKER, [TEST_AGENT.brain, codexBrain], 1);
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          TEST_AGENT.brain,
          codexBrain,
        ]);
        const preflightRun = machine.state.calls.find(
          ({ line }) =>
            line.startsWith("exec 'docker' 'run' ") && line.includes("'usine-preflight-"),
        );
        assert(preflightRun !== undefined, "the machine check ran in a container");
        // Claude is served by gateway.llm_providers: must NOT mount host login files.
        assert.notInclude(preflightRun.line, ".claude/.credentials.json");
        assert.notInclude(preflightRun.line, ".claude.json");
        // Codex uses boxd-managed host-login: MUST mount host login files.
        assert.include(preflightRun.line, ".codex/auth.json");
        assert.include(preflightRun.line, ".codex/config.toml");

        const prepared = yield* executor.prepare(request);
        yield* prepared.launch(sink);
        const attemptRun = machine.state.calls.find(
          ({ line }) =>
            line.startsWith("exec 'docker' 'run' ") &&
            line.includes("'usine-remote-run_execute_1'"),
        );
        assert(attemptRun !== undefined, "the Attempt ran in a container");
        assert.notInclude(attemptRun.line, ".claude/.credentials.json");
        assert.notInclude(attemptRun.line, ".claude.json");
        yield* machines.release(grant.hold);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntimeOf(
            machine,
            providers,
            gateway,
            mixedGatewayBoxdAddress,
            completes,
            harnessesLive,
            {
              harnessReadiness: () => (spec) =>
                Effect.succeed(HarnessReady.make({ harness: spec.harness })),
            },
          ),
        ),
      );
    },
  );
});
