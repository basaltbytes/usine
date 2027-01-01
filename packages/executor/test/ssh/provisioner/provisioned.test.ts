// @module-tag timing
import { anthropic, CredentialUpstream, openai, opencodeGo } from "@usine/core/agent/provider";
import { assert, describe, it } from "@effect/vitest";
import { RemoteShell } from "@usine/agents/child-host";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AttemptId } from "@usine/core/attempt";
import { RunId } from "@usine/core/run";
import {
  ProvisionerTimings,
  ProvisionerReuse,
  MachineAttemptLimit,
  MachineMaxAge,
  ContainerCpus,
  ContainerLimits,
  ContainerMemoryMib,
  ContainerPids,
} from "@usine/core/worker";
import type { AttemptRequest } from "@usine/durable/attempt-runtime";
import { completes, type StubParent, StubStorage } from "@usine/durable/testing";
import {
  LlmProvider,
  AnthropicSubscriptionToken,
  ChatGptLogin,
  HostFilePath,
} from "@usine/gateway";
import { TestClock } from "effect/testing";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schedule,
  Schema,
} from "effect";
import { CheckoutRequest, Executor, MachineCheck, WorkerMachines } from "../../../src/executor.ts";
import type { SshWorkerAddress } from "../../../src/ssh/model.ts";
import { BOXD_ENDPOINT } from "./boxd/fake.ts";
import { attemptTag } from "../../../src/ssh/provisioner/model.ts";
import { SshWorkers } from "../../../src/ssh/ssh.ts";
import {
  capturedLogs,
  fakeMachine,
  INSTANCE,
  LOCAL_TEMPORARY_DIRECTORY,
  request,
  TEST_AGENT,
  WORKER,
  stdinValue,
} from "../support.ts";
import { boxdSettings, hetznerSettings } from "./support.ts";
import { fakeGateway, gatewayAddress, openCodeGoProviders } from "../gateway/support.ts";
import { openCodeHarnesses } from "../harnesses.ts";
import { fakeProviders } from "./fake-providers.ts";

import {
  failedReattachment,
  MACHINE_RUN,
  gatewayRuntimeOf,
  ROOT,
  RUN,
  KEY,
  hetznerAddress,
  boatAddress,
  boxdAddress,
  sink,
  runtimeOf,
  pinnedEarlier,
} from "./fixtures.ts";

const codexAgent = Agent.make({
  name: AgentName.make("reviewer"),
  brain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-5.6-sol"),
    options: { effort: Effort.make("high") },
  }),
  persona: AgentPersona.make("Review the change."),
});

const codexRequest = CheckoutRequest.make({ ...request, agent: codexAgent });

const openCodeAgent = Agent.make({
  ...codexAgent,
  brain: BrainSpec.make({
    harness: Harness.make("opencode"),
    model: ModelId.make("gpt-test"),
    options: { effort: Effort.make("low") },
  }),
});

const openCodeRequest = CheckoutRequest.make({ ...request, agent: openCodeAgent });

/** A Gateway that holds only the OpenCode Go plan's key. */
const GO_PROVIDERS = openCodeGoProviders("sk-go-for-provisioned-tests");

const OPENAI_KEY = "sk-proj-openai-for-provisioned-tests";

/** The Attempt's Codex home on a provisioned machine under `ROOT`. */
const CODEX_HOME = `${ROOT}/workers/eu-one/codex/remote-run_execute_1`;

/** A Gateway with a Claude subscription token and a ChatGPT login. */
const SUBSCRIPTION_PROVIDERS = {
  "anthropic-messages": LlmProvider.make({
    upstream: Option.some(CredentialUpstream.make("https://api.anthropic.com")),
    credential: AnthropicSubscriptionToken.make({
      token: Redacted.make("sk-ant-oat01-for-provisioned-tests"),
    }),
  }),
  "openai-responses": LlmProvider.make({
    upstream: Option.some(CredentialUpstream.make("https://chatgpt.com/backend-api/codex")),
    credential: ChatGptLogin.make({
      authFile: HostFilePath.make("/var/lib/usine-gateway/chatgpt/auth.json"),
      tokenUrl: CredentialUpstream.make("https://auth.openai.com/oauth/token"),
    }),
  }),
};

/** Returns the public host key in the user data of the first server created. */
const createdHostKey = (providers: ReturnType<typeof fakeProviders>): string | undefined => {
  const userData = Schema.decodeUnknownOption(Schema.String)(
    providers.calls.find(({ method, path }) => method === "POST" && path === "/servers")?.body
      ?.user_data,
  );
  return Option.getOrUndefined(
    Option.flatMapNullishOr(userData, (text) => /^ {2}ed25519_public: (.+)$/mu.exec(text)?.[1]),
  );
};

/** Returns a provisioned Hetzner Worker behind a Gateway with `llmProviders`. */
const gatewayHetznerAddress = (
  llmProviders: ReadonlyArray<string>,
  apiKeys: { readonly openai?: string } = {},
): SshWorkerAddress => ({
  ...gatewayAddress({ llmProviders }),
  port: Option.none(),
  root: ROOT,
  machine: {
    _tag: "Provisioned",
    provisioner: hetznerSettings({
      apiKeys: apiKeys.openai === undefined ? {} : { [openai.id]: Redacted.make(apiKeys.openai) },
    }),
  },
});

describe("Provisioned SSH Worker behind a Gateway", () => {
  it.live(
    "creates the server on the Gateway's network without public addresses, jumps through the Gateway, and attaches the token there",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const gateway = fakeGateway(machine);
      const address: SshWorkerAddress = {
        ...gatewayAddress(),
        port: Option.none(),
        root: ROOT,
        machine: { _tag: "Provisioned", provisioner: hetznerSettings() },
      };
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 2);
        assert.isTrue(Option.isSome(report.deferred));
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          TEST_AGENT.brain,
        ]);
        const created = providers.calls.find(
          ({ method, path }) => method === "POST" && path === "/servers",
        );
        assert.deepInclude(created?.body ?? {}, {
          networks: [7],
          public_net: { enable_ipv4: false, enable_ipv6: false },
        });

        const prepared = yield* executor.prepare(request);
        yield* prepared.launch(sink);
        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        assert.strictEqual(given.host.destination, "usine@10.42.0.5");
        const jump = given.host.ssh.args.indexOf("-J");
        assert.strictEqual(given.host.ssh.args[jump + 1], "usine-gateway");
        assert.isTrue(
          gateway.calls.some(({ method, path }) => method === "POST" && path === "/v1/attachments"),
          "the Attempt's token was attached to the Gateway",
        );
        yield* machines.release(grant.hold);
        assert.strictEqual(providers.hetzner.servers.size, 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(gatewayRuntimeOf(machine, providers, gateway, address, parent)),
      );
    },
  );

  it.live(
    "runs Codex on the Gateway's ChatGPT login: checks only the binary, writes the Attempt's Codex home, and sends the caller token",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const gateway = fakeGateway(machine, SUBSCRIPTION_PROVIDERS);
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        const report = yield* executor.preflight(WORKER, [codexAgent.brain], 1);
        assert.isTrue(Option.isSome(report.deferred));
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          codexAgent.brain,
        ]);
        const lines = machine.state.calls.map(({ line }) => line);
        assert.include(
          lines,
          "exec 'codex' '-c' 'features.multi_agent=false' '-c' 'features.plugins=false' '-c' 'features.remote_plugin=false' '-c' 'features.apps=false' '-c' 'check_for_update_on_startup=false' '-c' 'analytics.enabled=false' '--version'",
        );
        assert.isFalse(
          lines.some((line) => line.includes("http_connect")),
          "no login host is checked",
        );

        yield* (yield* executor.prepare(codexRequest)).launch(sink);
        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        assert.strictEqual(given.environment.CODEX_HOME, CODEX_HOME);
        assert.isString(stdinValue(given.host, "USINE_GATEWAY_TOKEN"));
        assert.notProperty(given.host.sshEnvironment, "USINE_GATEWAY_TOKEN");
        // The Gateway's credential wins over the provisioner's OpenAI API key.
        assert.notProperty(given.host.stdinEnvironment, "OPENAI_API_KEY");
        assert.notProperty(given.environment, "OPENAI_API_KEY");
        assert.isFalse(
          machine.state.calls.some(({ line }) => line.includes(OPENAI_KEY)),
          "the provisioner's key is in no command",
        );
        assert.include(
          machine.state.files.get(`${CODEX_HOME}/config.toml`) ?? "",
          'base_url = "http://llm.gw.test/openai-responses/v1"',
        );
        const currentGatewayCredential = yield* given.gatewayCredential;
        assert.deepStrictEqual(currentGatewayCredential, Option.some("subscription"));
        yield* machines.release(grant.hold);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntimeOf(
            machine,
            providers,
            gateway,
            gatewayHetznerAddress(["anthropic-messages", "openai-responses"], {
              openai: OPENAI_KEY,
            }),
            parent,
          ),
        ),
      );
    },
  );

  it.live(
    "refuses Codex behind a Gateway without openai and without an OpenAI API key, and checks the API host for one with a key",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const gateway = fakeGateway(machine);
      return Effect.gen(function* () {
        const refused = yield* Effect.gen(function* () {
          const executor = yield* Executor;
          return yield* executor.preflight(WORKER, [codexAgent.brain], 1).pipe(Effect.flip);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            gatewayRuntimeOf(
              machine,
              providers,
              gateway,
              gatewayHetznerAddress(["anthropic-messages"]),
            ),
          ),
        );
        assert(refused._tag === "WorkerCapabilityError");
        assert.strictEqual(refused.capability, "harness-login");
        assert.include(
          refused.message,
          "Add openai-responses to the gateway's llm_providers, with a subscription credential or an API key on the gateway, or set provisioner.api_keys.openai.",
        );

        machine.state.refusedHosts.add("api.openai.com");
        const blocked = yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const machines = yield* WorkerMachines;
          yield* executor.preflight(WORKER, [codexAgent.brain], 1);
          return yield* machines
            .create(WORKER, MACHINE_RUN, request.attemptId, [codexAgent.brain])
            .pipe(Effect.flip);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            gatewayRuntimeOf(
              machine,
              providers,
              gateway,
              gatewayHetznerAddress(["anthropic-messages"], { openai: OPENAI_KEY }),
            ),
          ),
        );
        assert.include(
          blocked.message,
          "Codex uses an API key on SSH worker \"eu-one\", and the gateway's forward proxy blocks api.openai.com. Add api.openai.com to the gateway's egress allowlist, or add openai-responses to the worker's llm_providers with the key on the gateway.",
        );
        assert.strictEqual(providers.hetzner.servers.size, 0, "the unusable machine was deleted");
      });
    },
  );
  it.live(
    "runs a bare OpenCode model on the provisioner's OpenAI key behind a Gateway that holds only the OpenCode Go slot, without the caller token",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const gateway = fakeGateway(machine, GO_PROVIDERS);
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        yield* executor.preflight(WORKER, [openCodeAgent.brain], 1);
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          openCodeAgent.brain,
        ]);
        yield* (yield* executor.prepare(openCodeRequest)).launch(sink);
        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        assert.strictEqual(stdinValue(given.host, "OPENAI_API_KEY"), OPENAI_KEY);
        // The Gateway holds no slot of OpenAI, so the Attempt gets no caller token for its model.
        assert.notProperty(given.host.stdinEnvironment ?? {}, "USINE_GATEWAY_TOKEN");
        assert.notProperty(given.host.sshEnvironment, "USINE_GATEWAY_TOKEN");
        assert.strictEqual(given.environment.USINE_OPENCODE_BASE_URL, "https://api.openai.com/v1");
        assert.notProperty(given.environment, "USINE_OPENCODE_OPENAI_BASE_URL");
        assert.notProperty(given.environment, "USINE_OPENCODE_GO_BASE_URL");
        const credential = yield* given.gatewayCredential;
        assert.deepStrictEqual(credential, Option.some("api-key"));
        yield* machines.release(grant.hold);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntimeOf(
            machine,
            providers,
            gateway,
            gatewayHetznerAddress([opencodeGo.slot], { openai: OPENAI_KEY }),
            parent,
            openCodeHarnesses,
          ),
        ),
      );
    },
  );

  it.live(
    "checks the OpenAI API host for a bare OpenCode model behind a Gateway that holds only the OpenCode Go slot",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const gateway = fakeGateway(machine, GO_PROVIDERS);
      machine.state.refusedHosts.add("api.openai.com");
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        yield* executor.preflight(WORKER, [openCodeAgent.brain], 1);
        const blocked = yield* machines
          .create(WORKER, MACHINE_RUN, request.attemptId, [openCodeAgent.brain])
          .pipe(Effect.flip);
        assert.include(
          blocked.message,
          "OpenCode uses an API key on SSH worker \"eu-one\", and the gateway's forward proxy blocks api.openai.com. Add api.openai.com to the gateway's egress allowlist, or add openai-responses to the worker's llm_providers with the key on the gateway.",
        );
        assert.strictEqual(providers.hetzner.servers.size, 0, "the unusable machine was deleted");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntimeOf(
            machine,
            providers,
            gateway,
            gatewayHetznerAddress([opencodeGo.slot], { openai: OPENAI_KEY }),
            completes,
            openCodeHarnesses,
          ),
        ),
      );
    },
  );

  it.live(
    "reports a Gateway from before protocol slots in the Worker's preflight and in the first machine check",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const gateway = fakeGateway(machine);
      gateway.switches.beforeProtocolSlots = true;
      const olderGateway = (upgrade: Option.Option<string>) =>
        assert(
          Option.isSome(upgrade) &&
            upgrade.value.startsWith("Gateway usine-gateway is older than this orchestrator: "),
          "the report says why the Gateway needs an upgrade",
        );
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
        assert.isTrue(Option.isSome(report.deferred));
        olderGateway(report.gatewayUpgrade);
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          TEST_AGENT.brain,
        ]);
        assert(Option.isSome(grant.checked), "the first machine of the day is checked");
        olderGateway(grant.checked.value.gatewayUpgrade);
        yield* machines.release(grant.hold);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntimeOf(
            machine,
            providers,
            gateway,
            gatewayHetznerAddress(["anthropic-messages"]),
          ),
        ),
      );
    },
  );
});

const clean = { findings: [], gatewayUpgrade: Option.none(), models: [] };

describe("Provisioned SSH Worker", () => {
  it.live(
    "creates a machine for the Run, runs the Attempt on it with the API key, and deletes it on release",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const logs = capturedLogs();
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        const currentProvisions = yield* machines.provisions(WORKER);
        assert.isTrue(currentProvisions);

        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          TEST_AGENT.brain,
        ]);
        const [server] = providers.hetzner.servers.values();
        assert(server !== undefined, "a server exists");
        assert.strictEqual(String(server.id), grant.id);
        assert.strictEqual(server.labels["usine-run"], RUN);
        assert.strictEqual(server.labels["usine-instance"], INSTANCE);
        assert.strictEqual(server.labels["usine-attempt"], attemptTag(request.attemptId));
        // The first machine of the day gets the machine preflight with the roster.
        assert.deepStrictEqual(
          grant.checked,
          Option.some(
            MachineCheck.make({
              brains: [TEST_AGENT.brain],
              containerLimits: Option.none(),
              ...clean,
            }),
          ),
        );
        const statuses = yield* machines.machines;
        assert.deepStrictEqual(
          statuses.map(({ state, id }) => [state, Option.getOrNull(id)]),
          [["ready", grant.id]],
        );

        assert.strictEqual(server.labels["usine-attempt"], attemptTag(request.attemptId));
        const prepared = yield* executor.prepare(request);
        assert.strictEqual(
          prepared.workspace.worktree,
          `${ROOT}/workers/eu-one/attempts/remote-run_execute_1`,
        );
        yield* prepared.launch(sink);
        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        // Its Claude children take this machine's login lock, not the Worker's.
        assert.deepStrictEqual(given.machine, Option.some(grant.id));
        const destination = `usine@${server.publicIp ?? ""}`;
        assert.strictEqual(given.host.destination, destination);
        const knownHosts = `${LOCAL_TEMPORARY_DIRECTORY}/hetzner-${grant.id}`;
        assert.include(given.host.ssh.args, "StrictHostKeyChecking=yes");
        assert.include(given.host.ssh.args, `HostKeyAlias=usine-hetzner-${grant.id}`);
        assert.include(given.host.ssh.args, `UserKnownHostsFile=${knownHosts}`);
        const hostKey = createdHostKey(providers);
        assert(hostKey !== undefined, "the server was created with a host key");
        assert.strictEqual(
          machine.state.localFiles.get(knownHosts),
          `usine-hetzner-${grant.id} ${hostKey}\n`,
        );
        const pinned = machine.state.localWrites.find(({ path }) => path === knownHosts);
        assert.strictEqual(pinned?.afterCalls, 0, "the key was pinned before the first connection");
        // Without Docker, the key goes over the SSH connection's stdin, never in a command line.
        assert.strictEqual(stdinValue(given.host, "ANTHROPIC_API_KEY"), KEY);
        assert.notProperty(given.host.sshEnvironment, "ANTHROPIC_API_KEY");
        assert.isFalse(machine.state.calls.some(({ line }) => line.includes(KEY)));
        assert.isTrue(
          machine.state.calls.every(({ command }) => command.args.includes(destination)),
          "every command ran on the new machine",
        );

        yield* machines.release(grant.hold);
        assert.strictEqual(providers.hetzner.servers.size, 0);
        const currentMachines = yield* machines.machines;
        assert.lengthOf(currentMachines, 0);
        assert.isFalse(machine.state.localFiles.has(knownHosts));
        assert.include(logs.lines.join("\n"), "Deleted the machine");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          runtimeOf(machine, providers, hetznerAddress, { parent }).pipe(
            Layer.provideMerge(logs.layer),
          ),
        ),
      );
    },
  );

  // The Gateway holds the OpenCode Go slot, so it holds and mounts the OpenCode home either way.
  it.live.each([
    { harness: "OpenCode", checkout: openCodeRequest, variable: "USINE_OPENCODE_HOME" },
    { harness: "Codex", checkout: codexRequest, variable: "CODEX_HOME" },
  ])(
    "creates the $harness home of an Attempt on the provisioner's OpenAI key and mounts each harness home once in the Attempt's container",
    ({ checkout, variable }) => {
      const machine = fakeMachine();
      machine.state.docker = "running";
      const providers = fakeProviders();
      const gateway = fakeGateway(machine, GO_PROVIDERS);
      const openCodeHome = `${ROOT}/workers/eu-one/opencode/remote-run_execute_1`;
      const home = checkout === codexRequest ? CODEX_HOME : openCodeHome;
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        yield* executor.preflight(WORKER, [checkout.agent.brain], 1);
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          checkout.agent.brain,
        ]);
        yield* (yield* executor.prepare(checkout)).launch(sink);
        const run = machine.state.calls.find(
          ({ line }) =>
            line.startsWith("exec 'docker' 'run' ") &&
            line.includes("'usine-remote-run_execute_1'"),
        );
        assert(run !== undefined, "the Attempt ran in a container");
        assert.include(run.input, `OPENAI_API_KEY=${OPENAI_KEY}`);
        assert.include(run.input, `${variable}=${home}\n`);
        const mounts = (path: string) =>
          run.line.split(`type=bind,"source=${path}","destination=${path}"`).length - 1;
        assert.strictEqual(mounts(home), 1, "the container mounts the Attempt's harness home once");
        assert.strictEqual(mounts(openCodeHome), 1, "the container mounts the OpenCode home once");
        if (checkout === openCodeRequest)
          assert.isFalse(
            [...machine.state.files.keys()].some((path) => path.startsWith(`${home}/`)),
            "usine writes no file into the OpenCode home",
          );
        yield* machines.release(grant.hold);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntimeOf(
            machine,
            providers,
            gateway,
            gatewayHetznerAddress([opencodeGo.slot], { openai: OPENAI_KEY }),
            completes,
            openCodeHarnesses,
          ),
        ),
      );
    },
  );

  it.live("gives the API key to the Attempt's container on docker run's standard input", () => {
    const machine = fakeMachine();
    machine.state.docker = "running";
    const providers = fakeProviders();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const machines = yield* WorkerMachines;
      yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain]);

      const prepared = yield* executor.prepare(request);
      yield* prepared.launch(sink);
      const run = machine.state.calls.find(
        ({ line }) =>
          line.startsWith("exec 'docker' 'run' ") && line.includes("'usine-remote-run_execute_1'"),
      );
      assert(run !== undefined, "the Attempt ran in a container");
      assert.include(run.input, `ANTHROPIC_API_KEY=${KEY}`);
      assert.notInclude(run.line, KEY);
      // The machine has the SSH user's Claude Code login, which an API-key Attempt must not mount.
      assert.notInclude(run.line, ".claude/.credentials.json");
      assert.notInclude(run.line, ".claude.json");
      const preflight = machine.state.calls.find(
        ({ line }) => line.startsWith("exec 'docker' 'run' ") && line.includes("'usine-preflight-"),
      );
      assert(preflight !== undefined, "the machine check ran in a container");
      assert.notInclude(preflight.line, ".claude/.credentials.json");
      assert.notInclude(preflight.line, ".claude.json");
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, hetznerAddress)));
  });

  it.live(
    "keeps the machine of a checkout that a stopping process kept, and reattaches on it after the restart",
    () => {
      const machine = fakeMachine();
      machine.state.docker = "running";
      const address: SshWorkerAddress = {
        ...hetznerAddress,
        machine: {
          _tag: "Provisioned",
          provisioner: hetznerSettings({
            reuse: Option.some(
              ProvisionerReuse.make({
                attempts: MachineAttemptLimit.make(5),
                maxAge: MachineMaxAge.make("2h"),
              }),
            ),
          }),
        },
      };
      const providers = fakeProviders();
      const storage = new StubStorage();
      return Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const working: StubParent = () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const machines = yield* WorkerMachines;
          const warm = yield* machines.create(
            WORKER,
            MACHINE_RUN,
            AttemptId.make("warm/execute/1"),
            [],
          );
          yield* machines.release(warm.hold);
          const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
            TEST_AGENT.brain,
          ]);

          assert.strictEqual(grant.id, warm.id);

          const launch = yield* (yield* executor.prepare(request))
            .launch(sink)
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* Fiber.interrupt(launch);
          // The engine releases the slot as the process stops.
          yield* machines.release(grant.hold);
          assert.strictEqual(providers.hetzner.servers.size, 1, "the machine keeps the checkout");
          yield* machines.sweep;
          assert.strictEqual(providers.hetzner.servers.size, 1);
          const workers = yield* SshWorkers;
          yield* workers.removeWorker(WORKER);
          yield* workers.addWorker(address);
          yield* machines.sweep;
          assert.strictEqual(
            providers.hetzner.servers.size,
            1,
            "restoring the worker preserves a previously located machine's checkout",
          );
          const restored = yield* machines.adopt(WORKER, request.attemptId);
          assert.isTrue(Option.isSome(restored));
          if (Option.isSome(restored)) yield* machines.release(restored.value);
          assert.strictEqual(providers.hetzner.servers.size, 1);
        }).pipe(
          Effect.scoped,
          Effect.provide(runtimeOf(machine, providers, address, { parent: working, storage })),
        );

        let given: AttemptRequest | undefined;
        const parent: StubParent = (context) => {
          given = context.request;
          return completes(context);
        };
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const machines = yield* WorkerMachines;
          const live = yield* executor.isLive(request.attemptId);
          assert.isTrue(live);
          const hold = yield* machines.adopt(WORKER, request.attemptId);
          assert.isTrue(Option.isSome(hold));
          const prepared = yield* executor.prepare(
            CheckoutRequest.make({ ...request, reattach: true }),
          );
          assert.strictEqual((yield* machines.machines)[0]?.attempts, 2);
          yield* prepared.launch(sink);
          const [server] = providers.hetzner.servers.values();
          assert(server !== undefined && given !== undefined && Schema.is(RemoteShell)(given.host));
          assert.strictEqual(given.host.destination, `usine@${server.publicIp ?? ""}`);
          if (Option.isSome(hold)) yield* machines.release(hold.value);
          assert.strictEqual(providers.hetzner.servers.size, 0);
        }).pipe(
          Effect.scoped,
          Effect.provide(runtimeOf(machine, providers, address, { parent, storage })),
        );
      });
    },
  );

  it.effect(
    "reuses checked container limits until the configured machine check interval elapses",
    () =>
      Effect.gen(function* () {
        const machine = fakeMachine();
        machine.state.docker = "running";
        machine.state.kernelMemory = "readable";
        machine.state.memoryGib = 8;
        const providers = fakeProviders();
        providers.hetzner.startingReads = 0;
        const derivingAddress: SshWorkerAddress = {
          ...hetznerAddress,
          machine: {
            _tag: "Provisioned",
            provisioner: hetznerSettings({
              timings: yield* Schema.decodeEffect(ProvisionerTimings)({ machineCheckInterval: 60 }),
            }),
          },
          container: {
            image: Option.none(),
            cpus: Option.none(),
            memoryMib: Option.none(),
            pids: Option.none(),
            shmSizeMib: Option.none(),
            tmpfsSizeMib: Option.none(),
          },
        };
        return yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const machines = yield* WorkerMachines;
          const first = yield* machines.create(
            WORKER,
            MACHINE_RUN,
            AttemptId.make("first/execute/1"),
            [TEST_AGENT.brain],
          );
          const count = (matches: (line: string) => boolean) =>
            machine.state.calls.filter(({ line }) => matches(line)).length;
          const memoryChecks = () => count((line) => line === "exec 'cat' '/proc/meminfo'");
          const resourceReads = () => count((line) => line.includes("nproc"));
          const cachePreparations = () => count((line) => line.includes("volume create"));
          assert.strictEqual(cachePreparations(), 2);
          assert.strictEqual(memoryChecks(), 1);
          // Each machine runs one Attempt, so the limits are the machine's less the host's reserve.
          assert.deepStrictEqual(
            first.checked,
            Option.some(
              MachineCheck.make({
                brains: [TEST_AGENT.brain],
                containerLimits: Option.some(
                  ContainerLimits.make({
                    cpus: ContainerCpus.make(4),
                    memoryMib: ContainerMemoryMib.make(7168),
                    pids: ContainerPids.make(60976),
                  }),
                ),
                ...clean,
              }),
            ),
          );

          yield* TestClock.adjust("59 seconds");
          machine.state.cpus = 8;
          const second = yield* machines.create(
            WORKER,
            { ...MACHINE_RUN, id: RunId.make("other-run") },
            request.attemptId,
            [TEST_AGENT.brain],
          );
          assert.isTrue(Option.isNone(second.checked));
          assert.strictEqual(memoryChecks(), 1);
          assert.strictEqual(resourceReads(), 1);
          assert.strictEqual(cachePreparations(), 4);
          assert.strictEqual(providers.hetzner.servers.size, 2);

          const prepared = yield* executor.prepare(request);
          yield* prepared.launch(sink);
          assert.strictEqual(cachePreparations(), 4);
          const run = machine.state.calls.find(({ line }) =>
            line.startsWith("exec 'docker' 'run' '--detach' '--name' 'usine-remote-run_execute_1'"),
          );
          assert.include(
            run?.line,
            "'--cpus' '4' '--memory' '7168m' '--memory-swap' '7168m' '--pids-limit' '60976'",
          );
          yield* TestClock.adjust("1 second");
          const third = yield* machines.create(
            WORKER,
            MACHINE_RUN,
            AttemptId.make("third/execute/1"),
            [TEST_AGENT.brain],
          );
          assert.isTrue(Option.isSome(third.checked));
          assert.strictEqual(memoryChecks(), 2);
        }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, derivingAddress)));
      }),
  );

  it.live(
    "fails a creation that the provider refuses or whose machine never answers, and leaves no machine",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      return Effect.gen(function* () {
        const machines = yield* WorkerMachines;
        providers.hetzner.createFails = {
          status: 403,
          code: "resource_limit_exceeded",
          message: "project limit exceeded",
        };
        const quota = yield* machines
          .create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain])
          .pipe(Effect.flip);
        assert(quota._tag === "MachineUnavailableError");
        assert.strictEqual(quota.reason, "quota");
        const currentMachines = yield* machines.machines;
        assert.lengthOf(currentMachines, 0);

        providers.hetzner.createFails = undefined;
        machine.state.reachable = false;
        const silent = yield* machines
          .create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain])
          .pipe(Effect.flip);
        assert(silent._tag === "MachineUnavailableError");
        assert.strictEqual(silent.reason, "timeout");
        assert.strictEqual(providers.hetzner.servers.size, 0, "the silent machine was deleted");
        const nextMachines = yield* machines.machines;
        assert.lengthOf(nextMachines, 0);

        machine.state.reachable = true;
        machine.state.memoryGib = 1;
        const unchecked = yield* machines
          .create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain])
          .pipe(Effect.flip);
        assert(unchecked._tag === "WorkerCapabilityError");
        assert.strictEqual(unchecked.capability, "memory");
        assert.strictEqual(providers.hetzner.servers.size, 0);
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, hetznerAddress)));
    },
  );

  it.live(
    "sweeps the machines of earlier processes that no Attempt holds, and keeps the ones it holds",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const earlier = (id: number, attempt: string | undefined) => {
        const labels = new Map<string, string>([
          ["usine-instance", INSTANCE],
          ["usine-worker", WORKER],
          ["usine-run", "earlier-run"],
          ["usine-process", "earlier00000"],
        ]);
        if (attempt !== undefined) labels.set("usine-attempt", attempt);
        pinnedEarlier(machine, id);
        providers.hetzner.servers.set(id, {
          id,
          name: `usine-eu-one-${String(id)}`,
          status: "running",
          created: DateTime.formatIso(DateTime.nowUnsafe()),
          labels: Object.fromEntries(labels),
          privateIp: undefined,
          publicIp: "203.0.113.90",
          startingReads: 0,
        });
      };
      return Effect.gen(function* () {
        const machines = yield* WorkerMachines;
        earlier(11, attemptTag(request.attemptId));
        earlier(15, attemptTag(request.attemptId));
        earlier(12, "hdeadbeefdeadbeef");
        earlier(13, undefined);
        providers.hetzner.servers.set(14, {
          ...providers.hetzner.servers.get(13)!,
          id: 14,
          labels: {
            ...providers.hetzner.servers.get(13)!.labels,
            "usine-instance": "github-app-1",
          },
        });
        // Startup recovery occupies the slot of the Attempt that still runs on server 11.
        const adopted = yield* machines.adopt(WORKER, request.attemptId);
        assert.isTrue(Option.isSome(adopted));
        yield* failedReattachment;
        const ours = yield* machines.create(
          WORKER,
          MACHINE_RUN,
          AttemptId.make("other-run/execute/1"),
          [TEST_AGENT.brain],
        );
        yield* machines.sweep;
        assert.deepStrictEqual(
          [...providers.hetzner.servers.keys()].sort(),
          [11, 14, Number(ours.id)].sort(),
          "the orphans of this instance are deleted, the held ones and another instance's stay",
        );
        if (Option.isSome(adopted)) yield* machines.release(adopted.value);
        assert.isTrue(providers.hetzner.servers.has(11), "it can have the Attempt's checkout");
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, hetznerAddress)));
    },
  );

  it.live(
    "keeps a machine whose sweep can't delete it until a later sweep can, and a held machine whose slot isn't released",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      return Effect.gen(function* () {
        const machines = yield* WorkerMachines;
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          TEST_AGENT.brain,
        ]);

        // A kept checkout's slot isn't released, so a sweep leaves its machine.
        yield* machines.sweep;
        assert.strictEqual(providers.hetzner.servers.size, 1);

        providers.hetzner.deleteFails = { status: 500, code: "server_error", message: "down" };
        yield* machines.release(grant.hold);
        assert.strictEqual(providers.hetzner.servers.size, 1);

        assert.deepStrictEqual(
          (yield* machines.machines).map(({ state }) => state),
          ["deleting"],
        );
        providers.hetzner.deleteFails = undefined;
        yield* machines.sweep;
        assert.strictEqual(providers.hetzner.servers.size, 0);
        const currentMachines = yield* machines.machines;
        assert.lengthOf(currentMachines, 0);
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, hetznerAddress)));
    },
  );

  it.live(
    "keeps a machine with no recorded host key through worker removal and restoration",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        providers.hetzner.servers.set(22, {
          id: 22,
          name: "usine-eu-one-22",
          status: "running",
          created: DateTime.formatIso(DateTime.nowUnsafe()),
          labels: {
            "usine-instance": INSTANCE,
            "usine-worker": WORKER,
            "usine-run": RUN,
            "usine-process": "earlier00000",
            "usine-attempt": attemptTag(request.attemptId),
          },
          privateIp: undefined,
          publicIp: "203.0.113.92",
          startingReads: 0,
        });
        const refused = yield* executor
          .recover(
            {
              attemptId: request.attemptId,
              worker: WORKER,
              repository: request.repository,
              ref: request.salvageRef,
              permissions: "write",
              succeeded: true,
              open: false,
              rejected: Option.none(),
            },
            sink,
            Effect.succeed(request.commitAuthor),
          )
          .pipe(Effect.flip);
        assert.include(refused.message, "usine has no SSH host key for hetzner machine 22");
        assert.include(refused.message, "doesn't trust the host key of a first connection");
        assert.isFalse(
          machine.state.calls.some(({ command }) => command.args.includes("usine@203.0.113.92")),
          "nothing connected to the machine",
        );
        assert.isTrue(providers.hetzner.servers.has(22), "the machine and its checkout stay");
        const machines = yield* WorkerMachines;
        const workers = yield* SshWorkers;
        yield* machines.sweep;
        yield* workers.removeWorker(WORKER);
        assert.isTrue(providers.hetzner.servers.has(22), "removal preserves the checkout");
        yield* workers.addWorker(hetznerAddress);
        yield* machines.sweep;
        assert.isTrue(
          providers.hetzner.servers.has(22),
          "restoring the worker preserves the unrecovered checkout",
        );
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, hetznerAddress)));
    },
  );

  it.live(
    "preflights without a machine: the provider, then the harness credentials, and defers the harness checks",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 4);
        assert.isTrue(Option.isNone(report.degraded));
        assert.isTrue(Option.isSome(report.deferred));
        assert.lengthOf(machine.state.calls, 0, "no machine was contacted");
        assert.strictEqual(providers.hetzner.servers.size, 0, "no machine was created");

        const codex = yield* executor.preflight(WORKER, [codexAgent.brain], 1).pipe(Effect.flip);
        assert(codex._tag === "WorkerCapabilityError");
        assert.strictEqual(codex.capability, "harness-login");
        assert.include(codex.message, "Set provisioner.api_keys.openai.");
        assert.include(codex.message, "A subscription login needs a gateway");

        const pi = yield* executor
          .preflight(
            WORKER,
            [
              BrainSpec.make({
                harness: Harness.make("pi"),
                model: ModelId.make("anthropic/claude-sonnet-5"),
                options: { effort: Effort.make("high") },
              }),
            ],
            1,
          )
          .pipe(Effect.flip);
        assert.include(pi.message, "pi cannot run as coding-agent at container: lacks container");

        providers.hetzner.token = "rotated";
        const token = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1).pipe(Effect.flip);
        assert(token._tag === "WorkerCapabilityError");
        assert.strictEqual(token.capability, "provider");
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, hetznerAddress)));
    },
  );

  it.live(
    "runs Codex with the provisioner's OpenAI API key: checks only the binary, and writes a Codex home that reads the key from the environment",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      const keyed: SshWorkerAddress = {
        ...hetznerAddress,
        machine: {
          _tag: "Provisioned",
          provisioner: hetznerSettings({
            network: Option.none(),
            apiKeys: { [anthropic.id]: Redacted.make(KEY), [openai.id]: Redacted.make(OPENAI_KEY) },
          }),
        },
      };
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        const report = yield* executor.preflight(WORKER, [codexAgent.brain], 1);
        assert.isTrue(Option.isSome(report.deferred));
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          codexAgent.brain,
        ]);
        assert.include(
          machine.state.calls.map(({ line }) => line),
          "exec 'codex' '-c' 'features.multi_agent=false' '-c' 'features.plugins=false' '-c' 'features.remote_plugin=false' '-c' 'features.apps=false' '-c' 'check_for_update_on_startup=false' '-c' 'analytics.enabled=false' '--version'",
        );

        yield* (yield* executor.prepare(codexRequest)).launch(sink);
        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        assert.strictEqual(given.environment.CODEX_HOME, CODEX_HOME);
        assert.strictEqual(stdinValue(given.host, "OPENAI_API_KEY"), OPENAI_KEY);
        assert.notProperty(given.host.stdinEnvironment, "ANTHROPIC_API_KEY");
        const config = machine.state.files.get(`${CODEX_HOME}/config.toml`) ?? "";
        assert.include(config, 'base_url = "https://api.openai.com/v1"');
        assert.include(config, 'env_key = "OPENAI_API_KEY"');
        assert.include(config, "requires_openai_auth = false");
        assert.isFalse(
          machine.state.calls.some(({ line }) => line.includes(OPENAI_KEY)),
          "the key is in no command line",
        );
        const currentGatewayCredential = yield* given.gatewayCredential;
        assert.deepStrictEqual(currentGatewayCredential, Option.some("api-key"));
        assert.isTrue(
          machine.state.calls.some(
            ({ line }) => line.includes('rm -rf "$1"') && line.includes(CODEX_HOME),
          ),
          "the Attempt's Codex home is removed",
        );
        yield* machines.release(grant.hold);
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, keyed, { parent })));
    },
  );

  it.live("creates a Boat machine and pins its host key", () => {
    const machine = fakeMachine();
    machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAAOperatorKey usine\n");
    const providers = fakeProviders();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const machines = yield* WorkerMachines;
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
        TEST_AGENT.brain,
      ]);
      const known = machine.state.localFiles.get(`${LOCAL_TEMPORARY_DIRECTORY}/boat-${grant.id}`);
      assert.strictEqual(known, `usine-boat-${grant.id} ${providers.boat.hostKey ?? ""}\n`);
      const key = providers.calls.find(({ path }) => path.endsWith("/sshkey"));
      assert.deepStrictEqual(key?.body, { key: "ssh-ed25519 AAAAOperatorKey usine" });
      assert.isTrue(
        machine.state.calls.some(({ command }) =>
          command.args.includes("StrictHostKeyChecking=yes"),
        ),
      );
      yield* machines.release(grant.hold);
      assert.strictEqual(providers.boat.sandboxes.size, 0);
      assert.isUndefined(
        machine.state.localFiles.get(`${LOCAL_TEMPORARY_DIRECTORY}/boat-${grant.id}`),
      );
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, boatAddress)));
  });

  it.live(
    "refuses a Boat machine whose API reports no host key and deletes it without connecting",
    () => {
      const machine = fakeMachine();
      machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAAOperatorKey usine\n");
      const providers = fakeProviders();
      providers.boat.hostKey = undefined;
      return Effect.gen(function* () {
        const machines = yield* WorkerMachines;
        const refused = yield* machines
          .create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain])
          .pipe(Effect.flip);
        assert(refused._tag === "MachineUnavailableError");
        assert.strictEqual(refused.reason, "provider");
        assert.include(refused.message, "doesn't trust the host key of a first connection");
        assert.lengthOf(machine.state.calls, 0, "nothing connected to the sandbox");
        assert.strictEqual(providers.boat.sandboxes.size, 0, "the sandbox was deleted");
        const currentMachines = yield* machines.machines;
        assert.lengthOf(currentMachines, 0);
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, boatAddress)));
    },
  );

  it.live(
    "runs a boxd machine's commands in this process over one Exec connection with the API key, without an SSH key or host key",
    () => {
      const machine = fakeMachine();
      const providers = fakeProviders();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
        const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
          TEST_AGENT.brain,
        ]);
        const calls = machine.state.calls.filter(({ command }) => command.args.at(-3) === grant.id);
        assert.isAbove(calls.length, 0, "commands ran on the new machine");
        for (const { command } of calls) assert.strictEqual(command.command, "boxd-exec");
        assert.isFalse(
          machine.state.calls.some(({ command }) => command.command !== "boxd-exec"),
          "no local process ran a boxd command",
        );
        assert.deepStrictEqual(providers.boxd.connections, [
          { endpoint: BOXD_ENDPOINT, credential: Redacted.value(boxdSettings().token) },
        ]);
        assert.isFalse(
          [...machine.state.localFiles.keys()].some((file) => file.includes(`boxd-${grant.id}`)),
          "no known_hosts or OpenSSH config file",
        );
        yield* machines.release(grant.hold);
        assert.strictEqual(providers.boxd.machines.size, 0);
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, boxdAddress)));
    },
  );

  it.live("waits until a new boxd machine runs commands over Exec, then prepares it", () => {
    const machine = fakeMachine();
    const providers = fakeProviders();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const machines = yield* WorkerMachines;
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      machine.state.reachable = false;
      yield* Effect.forkScoped(
        Effect.sync(() => machine.state.refusedCalls).pipe(
          Effect.repeat({
            until: (refused) => refused >= 3,
            schedule: Schedule.spaced("5 millis"),
          }),
          Effect.andThen(
            Effect.sync(() => {
              machine.state.reachable = true;
            }),
          ),
        ),
      );
      const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
        TEST_AGENT.brain,
      ]);
      assert.isAtLeast(machine.state.refusedCalls, 3);
      assert.isTrue(
        machine.state.calls.some(({ command }) => command.args.at(-3) === grant.id),
        "the machine ran its readiness check once it answered",
      );
      yield* machines.release(grant.hold);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, boxdAddress)));
  });

  it.live("refuses a Boat Worker whose identity file has no public key", () => {
    const machine = fakeMachine();
    const providers = fakeProviders();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const refused = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1).pipe(Effect.flip);
      assert(refused._tag === "WorkerCapabilityError");
      assert.include(refused.message, "/keys/usine_boat.pub");
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, boatAddress)));
  });
});
