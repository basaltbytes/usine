// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import {
  anthropic,
  CredentialUpstream,
  type GatewaySlot,
  openai,
} from "@usine/core/agent/provider";
import { Agent } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptId } from "@usine/core/attempt";
import { AnthropicSubscriptionToken, LlmProvider } from "@usine/gateway";
import { Effect, type Layer, Option, Redacted } from "effect";
import type { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import {
  CheckoutRequest,
  Executor,
  type ExecutorError,
  type MachineUnavailableError,
  WorkerMachines,
} from "../../../../src/executor.ts";
import type { BoxdProvisioner, SshWorkerAddress } from "../../../../src/ssh/model.ts";
import { failureAtLimit, reattaching } from "../../../checkout/support.ts";
import { fakeGateway, gatewayAddress } from "../../gateway/support.ts";
import { fakeMachine, request, TEST_AGENT, WORKER } from "../../support.ts";
import { fakeProviders } from "../fake-providers.ts";
import { fakeTailnet, tailnet } from "../fake-tailnet.ts";
import { boxdAddress, gatewayRuntimeOf, MACHINE_RUN, runtimeOf, sink } from "../fixtures.ts";
import { boxdSettings } from "../support.ts";

const ANTHROPIC_KEY = "sk-ant-api-for-boxd-managed-tests";
const OPENAI_KEY = "sk-proj-openai-for-boxd-managed-tests";

const claudeBrain = TEST_AGENT.brain;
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

/**
 * The login files of each harness on a private boxd machine with its integrations connected, as
 * observed on a restore from a snapshot. boxd serves the credential files from a FUSE mount each.
 */
const CLAUDE_LOGIN = [".claude/.credentials.json", ".claude.json"];
const CODEX_LOGIN = [".codex/auth.json"];
/** Holds a Google refresh token, unlike the files of the other two. */
const ANTIGRAVITY_LOGIN = [".gemini/antigravity-cli/antigravity-oauth-token"];
const LOGINS = [...CLAUDE_LOGIN, ...CODEX_LOGIN, ...ANTIGRAVITY_LOGIN];

const boxdWorker = (
  overrides: Partial<BoxdProvisioner>,
  behind: SshWorkerAddress = boxdAddress,
): SshWorkerAddress => ({
  ...behind,
  root: boxdAddress.root,
  port: Option.none(),
  identityFile: Option.none(),
  machine: {
    _tag: "Provisioned",
    provisioner: boxdSettings({
      isolated: false,
      managedSignIns: true,
      apiKeys: {},
      ...overrides,
    }),
  },
});

/** Returns a machine that has the login files of every connected integration, and Docker. */
const signedInMachine = () => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  machine.state.models = {
    claude: [claudeBrain.model],
    codex: [codexBrain.model],
    antigravity: [antigravityBrain.model],
  };
  for (const file of LOGINS) machine.state.homeFiles.add(file);
  return machine;
};

/** Provides a managed worker whose tailnet gateway holds the slot of Anthropic, and no other. */
const tailnetRuntimeOf = (machine: ReturnType<typeof fakeMachine>) => {
  // A tailnet machine reaches the Gateway directly, not through a forwarded proxy.
  machine.state.forwardProxyReachable = false;
  const held: ReadonlyArray<GatewaySlot> = [anthropic.slot];
  const providers = fakeProviders();
  const api = fakeTailnet();
  const gateway = fakeGateway(machine, {
    [anthropic.slot]: LlmProvider.make({
      upstream: Option.some(CredentialUpstream.make("https://api.anthropic.com")),
      credential: AnthropicSubscriptionToken.make({ token: Redacted.make("sk-ant-oat01-test") }),
    }),
  });
  return gatewayRuntimeOf(
    machine,
    {
      ...providers,
      over: <E, R>(underlying: Layer.Layer<HttpClient.HttpClient, E, R>) =>
        providers.over(api.over(underlying)),
    },
    gateway,
    boxdWorker({ tailnet: Option.some(tailnet) }, gatewayAddress({ llmProviders: held })),
  );
};

/** Returns the start of the container whose quoted name starts with `container`. */
const startOf = (machine: ReturnType<typeof fakeMachine>, container: string) => {
  const run = machine.state.calls.find(
    ({ line }) => line.startsWith("exec 'docker' 'run' ") && line.includes(container),
  );
  assert(run !== undefined, `no container ${container} ran`);
  return run;
};

/** Launches the Attempt `attemptId` of `brain` on a machine that the scope's end releases. */
const launchAttempt = Effect.fnUntraced(function* (brain: BrainSpec, attemptId: AttemptId) {
  const executor = yield* Executor;
  const machines = yield* WorkerMachines;
  yield* Effect.acquireRelease(
    machines.create(WORKER, MACHINE_RUN, attemptId, [brain]),
    ({ hold }) => machines.release(hold),
  );
  const prepared = yield* executor.prepare(
    CheckoutRequest.make({ ...request, attemptId, agent: Agent.make({ ...TEST_AGENT, brain }) }),
  );
  yield* prepared.launch(sink);
});

/** Runs an attempt of `brain` on a new machine, and returns the start of each of its containers. */
const launch = Effect.fnUntraced(function* (
  machine: ReturnType<typeof fakeMachine>,
  brain: BrainSpec,
) {
  const executor = yield* Executor;
  yield* executor.preflight(WORKER, [brain], 1);
  yield* Effect.scoped(launchAttempt(brain, request.attemptId));
  return {
    check: startOf(machine, "'usine-preflight-"),
    attempt: startOf(machine, "'usine-remote-run_execute_1'"),
  };
});

/** Asserts that `line` mounts the files of `mounted`, and no other login file. */
const assertLogin = (line: string, mounted: ReadonlyArray<string>) => {
  for (const file of LOGINS)
    if (mounted.includes(file)) assert.include(line, file);
    else assert.notInclude(line, file);
};

const assertContainerRequired = (refused: ExecutorError | MachineUnavailableError) => {
  assert(refused._tag === "WorkerCapabilityError");
  assert.strictEqual(refused.capability, "container");
  assert.include(refused.message, "provisioner.managed_sign_ins: true");
};

describe("boxd managed sign-ins", () => {
  it.live(
    "needs the opt-in, and a harness whose containers can use the sign-in, to pass preflight without a key",
    () => {
      const machine = signedInMachine();
      const providers = fakeProviders();
      const refusal = (address: SshWorkerAddress, brain: BrainSpec) =>
        Effect.gen(function* () {
          const executor = yield* Executor;
          const refused = yield* executor.preflight(WORKER, [brain], 1).pipe(Effect.flip);
          assert(refused._tag === "WorkerCapabilityError");
          assert.strictEqual(refused.capability, "harness-login");
          return refused.message;
        }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
      return Effect.gen(function* () {
        yield* refusal(boxdWorker({ managedSignIns: false }), claudeBrain);
        const loginless = yield* refusal(boxdWorker({}), opencodeBrain);
        assert.include(loginless, "provisioner.api_keys.openai");
        assert.include(loginless, "can't use a boxd-managed sign-in");
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          yield* executor.preflight(WORKER, [claudeBrain, opencodeBrain], 1);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            runtimeOf(
              machine,
              providers,
              boxdWorker({ apiKeys: { [openai.id]: Redacted.make(OPENAI_KEY) } }),
            ),
          ),
        );
      });
    },
  );

  for (const [brain, login] of [
    [claudeBrain, CLAUDE_LOGIN],
    [codexBrain, CODEX_LOGIN],
    [antigravityBrain, ANTIGRAVITY_LOGIN],
  ] as const)
    it.live(
      `restores a non-isolated machine and mounts only the login files of ${brain.harness}`,
      () => {
        const machine = signedInMachine();
        const providers = fakeProviders();
        return Effect.gen(function* () {
          const { check, attempt } = yield* launch(machine, brain);
          assertLogin(check.line, login);
          assertLogin(attempt.line, login);
          assert.deepStrictEqual(
            providers.boxd.creates.map(({ isolated }) => isolated),
            [false],
          );
        }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, boxdWorker({}))));
      },
    );

  it.live("mounts each harness's own login files in concurrent attempts on one machine", () => {
    const machine = signedInMachine();
    return Effect.gen(function* () {
      yield* launchAttempt(antigravityBrain, AttemptId.make("remote-run/execute/1"));
      yield* launchAttempt(claudeBrain, AttemptId.make("remote-run/execute/2"));
      assertLogin(startOf(machine, "'usine-remote-run_execute_1'").line, ANTIGRAVITY_LOGIN);
      assertLogin(startOf(machine, "'usine-remote-run_execute_2'").line, CLAUDE_LOGIN);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, fakeProviders(), boxdWorker({}))));
  });

  // The login files stay on the machine, so only the harness's own status command can tell.
  for (const [brain, login] of [
    [claudeBrain, "claudeLoggedIn"],
    [antigravityBrain, "antigravityLoggedIn"],
  ] as const)
    it.live(`refuses a new machine on which ${brain.harness} isn't signed in`, () => {
      const machine = signedInMachine();
      machine.state[login] = false;
      return Effect.gen(function* () {
        const machines = yield* WorkerMachines;
        const refused = yield* machines
          .create(WORKER, MACHINE_RUN, request.attemptId, [brain])
          .pipe(Effect.flip);
        assert(refused._tag === "WorkerCapabilityError");
        assert.strictEqual(refused.capability, "harness-login");
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, fakeProviders(), boxdWorker({}))));
    });

  // The machine's user can read every sign-in, including Antigravity's refresh token, whichever
  // credential the attempt itself uses.
  for (const [credential, runtime] of [
    [
      "the sign-in",
      (machine: ReturnType<typeof fakeMachine>) =>
        runtimeOf(machine, fakeProviders(), boxdWorker({})),
    ],
    [
      "an API key",
      (machine: ReturnType<typeof fakeMachine>) =>
        runtimeOf(
          machine,
          fakeProviders(),
          boxdWorker({ apiKeys: { [anthropic.id]: Redacted.make(ANTHROPIC_KEY) } }),
        ),
    ],
    ["a gateway slot", tailnetRuntimeOf],
  ] as const)
    it.live(
      `refuses a new machine without a container runtime for a harness with ${credential}`,
      () => {
        const machine = signedInMachine();
        machine.state.docker = "absent";
        return Effect.gen(function* () {
          const machines = yield* WorkerMachines;
          const refused = yield* machines
            .create(WORKER, MACHINE_RUN, request.attemptId, [claudeBrain])
            .pipe(Effect.flip);
          assertContainerRequired(refused);
        }).pipe(Effect.scoped, Effect.provide(runtime(machine)));
      },
    );

  it.live("after a restart, refuses an attempt whose machine has no container runtime", () => {
    const machine = signedInMachine();
    const providers = fakeProviders();
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const machines = yield* WorkerMachines;
        yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [claudeBrain]);
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, boxdWorker({}))));
      machine.state.docker = "absent";
      const refused = yield* Executor.pipe(
        Effect.flatMap((executor) =>
          failureAtLimit((retry) => executor.prepare(reattaching(request), retry)),
        ),
        Effect.scoped,
        Effect.provide([runtimeOf(machine, providers, boxdWorker({})), TestClock.layer()]),
      );
      assertContainerRequired(refused);
    });
  });

  it.live("gives a harness its API key instead of the login on the machine", () => {
    const machine = signedInMachine();
    return Effect.gen(function* () {
      const { check, attempt } = yield* launch(machine, claudeBrain);
      assertLogin(check.line, []);
      assertLogin(attempt.line, []);
      assert.include(attempt.input, ANTHROPIC_KEY);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        runtimeOf(
          machine,
          fakeProviders(),
          boxdWorker({ apiKeys: { [anthropic.id]: Redacted.make(ANTHROPIC_KEY) } }),
        ),
      ),
    );
  });

  it.live(
    "behind a tailnet gateway, mounts the login files of only the harness whose slot it doesn't hold",
    () =>
      Effect.forEach(
        [
          [claudeBrain, []],
          [codexBrain, CODEX_LOGIN],
        ] as const,
        ([brain, login]) => {
          const machine = signedInMachine();
          return Effect.gen(function* () {
            const { check, attempt } = yield* launch(machine, brain);
            assertLogin(check.line, login);
            assertLogin(attempt.line, login);
          }).pipe(Effect.scoped, Effect.provide(tailnetRuntimeOf(machine)));
        },
        { discard: true },
      ),
  );
});
