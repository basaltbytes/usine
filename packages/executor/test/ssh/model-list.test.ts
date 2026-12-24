// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import { Agent } from "@usine/core/agent";
import { anthropic, CredentialUpstream, openai, opencodeGo } from "@usine/core/agent/provider";
import { ApiKey, type Attachments, ChatGptLogin, HostFilePath, LlmProvider } from "@usine/gateway";
import { Deferred, Effect, Fiber, Layer, Option, Redacted, Tracer } from "effect";
import { TestClock } from "effect/testing";
import { CheckoutRequest, Executor, HarnessProgress, WorkerMachines } from "../../src/executor.ts";
import { startsModelList } from "../handles.ts";
import {
  attachmentsInForce,
  claimsOf,
  fakeGateway,
  gatewayAddress,
  gatewayRuntime,
  openCodeGoProviders,
} from "./gateway/support.ts";
import { ProvisionerSeconds, ProvisionerTimings } from "@usine/core/worker";
import { fakeProviders } from "./provisioner/fake-providers.ts";
import { hetznerSettings } from "./provisioner/support.ts";
import { hetznerAddress, KEY, MACHINE_RUN, runtimeOf } from "./provisioner/fixtures.ts";
import {
  capturedLogs,
  fakeMachine,
  mintingProvider,
  remoteWords,
  request,
  runtime,
  TEMPORARY_HOME,
  TEST_AGENT,
  WORKER,
} from "./support.ts";

const OFFERED = ["opus", "claude-sonnet-5-6"];
const claudeModels = [
  HarnessModels.make({
    harness: Harness.make("claude"),
    provider: anthropic.id,
    models: OFFERED.map((model) => ModelId.make(model)),
  }),
];

const codexModels = [
  HarnessModels.make({
    harness: Harness.make("codex"),
    provider: openai.id,
    models: [ModelId.make("gpt-5.6-sol")],
  }),
];

const codex = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: "low",
});

/** The progress of a preflight whose Codex check fails after Claude Code listed its models. */
const claudeListed = Option.some(
  HarnessProgress.make({
    passed: [TEST_AGENT.brain],
    decisions: [],
    failed: Option.some(codex),
    models: claudeModels,
  }),
);

/** Returns the calls that started a harness to list its models. */
const listCalls = (machine: ReturnType<typeof fakeMachine>) =>
  machine.state.calls.filter(({ line }) => startsModelList(line));

/** Returns `effect` with a tracer that completes `started` when a span named `name` starts. */
const signalSpan =
  (name: string, started: Deferred.Deferred<void>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Effect.tracer, (native) =>
      Effect.withTracer(
        effect,
        Tracer.make({
          span: (options) => {
            if (options.name === name) Deferred.doneUnsafe(started, Effect.void);
            return native.span(options);
          },
        }),
      ),
    );

describe("model lists of an SSH Worker's preflight", () => {
  it.effect("asks each harness once for its models with the machine's login", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED };
    const other = BrainSpec.make({ ...TEST_AGENT.brain, model: ModelId.make("claude-opus-5-6") });
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain, other], 1);
      assert.deepStrictEqual(report.models, claudeModels);
      assert.deepStrictEqual(
        listCalls(machine).map(({ stdinEnvironment }) => stdinEnvironment),
        [{}],
      );
      const line = listCalls(machine)[0]?.line;
      assert.include(line, "'--strict-mcp-config'", "the machine's MCP servers don't start");
      assert.match(line ?? "", /'--settings' '[^']*"disableAllHooks":true/u);
    }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
  });

  it.effect("passes without a list when Claude Code exits before it lists its models", () => {
    const machine = fakeMachine();
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      assert.deepStrictEqual(report.models, []);
      assert.lengthOf(listCalls(machine), 1);
      assert.include(logs.infos.join("\n"), "Preflight read no model list from the harness");
    }).pipe(
      Effect.scoped,
      Effect.provide(runtime(machine, mintingProvider()).pipe(Layer.provideMerge(logs.layer))),
    );
  });

  it.effect("doesn't list models when it prepares an Attempt", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED };
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.prepare(request);
      assert.deepStrictEqual(listCalls(machine), []);
    }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
  });

  it.effect("lists the models of a Gateway's credential with a caller token of its own", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED };
    const gateway = fakeGateway(machine);
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      assert.deepStrictEqual(report.models, claudeModels);
      const [list] = listCalls(machine);
      assert(list !== undefined);
      const token = list.stdinEnvironment.ANTHROPIC_AUTH_TOKEN;
      assert(token !== undefined && token !== "");
      assert.strictEqual(
        list.stdinEnvironment.ANTHROPIC_BASE_URL,
        "http://llm.gw.test/anthropic-messages",
      );
      for (const { line } of machine.state.calls) assert.notInclude(line, token);
      const left = yield* attachmentsInForce;
      assert.deepStrictEqual(left, []);
    }).pipe(Effect.scoped, Effect.provide(gatewayRuntime(machine, mintingProvider(), gateway)));
  });

  it.live("lists the models of a provisioner's API key on the machine that it creates", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED };
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const { checked, hold } = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
        TEST_AGENT.brain,
      ]);
      assert.deepStrictEqual(
        Option.map(checked, ({ models }) => models),
        Option.some(claudeModels),
      );
      assert.deepStrictEqual(
        listCalls(machine).map(({ stdinEnvironment }) => stdinEnvironment),
        [{ ANTHROPIC_API_KEY: KEY }],
      );
      for (const { line } of machine.state.calls) assert.notInclude(line, KEY);
      yield* machines.release(hold);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, fakeProviders(), hetznerAddress)));
  });

  const OPENAI_KEY = "sk-openai-for-provisioned-tests";
  /** A provisioned Worker whose Attempts get an API key for Anthropic and one for OpenAI. */
  const twoKeyAddress = {
    ...hetznerAddress,
    machine: {
      _tag: "Provisioned" as const,
      provisioner: hetznerSettings({
        network: Option.none(),
        timings: ProvisionerTimings.make({ sshWait: ProvisionerSeconds.make(1) }),
        apiKeys: {
          [anthropic.id]: Redacted.make(KEY),
          [openai.id]: Redacted.make(OPENAI_KEY),
        },
      }),
    },
  };

  it.live("lists the models of a decision brain's provider in the check of a new machine", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED, codex: ["gpt-5.6-sol"] };
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const { checked, hold } = yield* machines.create(
        WORKER,
        MACHINE_RUN,
        request.attemptId,
        [TEST_AGENT.brain],
        [codex],
      );
      assert(Option.isSome(checked));
      assert.deepStrictEqual(checked.value.models, [...claudeModels, ...codexModels]);
      assert.deepStrictEqual(checked.value.decisions, [codex]);
      assert.deepStrictEqual(
        listCalls(machine).map(({ stdinEnvironment }) => stdinEnvironment),
        [{ ANTHROPIC_API_KEY: KEY }, { CODEX_HOME: TEMPORARY_HOME, OPENAI_API_KEY: OPENAI_KEY }],
        "each harness gets the key of its own provider only",
      );
      yield* machines.release(hold);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, fakeProviders(), twoKeyAddress)));
  });

  it.live("keeps the lists read before a new machine's connection drops", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED };
    machine.state.codexVersion = undefined;
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const error = yield* machines
        .create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain, codex])
        .pipe(Effect.flip);
      assert(error._tag === "WorkerCapabilityError");
      assert.strictEqual(error.capability, "machine");
      assert.deepStrictEqual(error.progress, claudeListed);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, fakeProviders(), twoKeyAddress)));
  });

  it.live("keeps the lists read before the check of a new machine times out", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED };
    // The machine answers no command after Claude Code started to list its models.
    machine.state.whileListing = Effect.sync(() => {
      machine.state.stalled = true;
    });
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const error = yield* machines
        .create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain, codex])
        .pipe(Effect.flip);
      assert(error._tag === "WorkerCapabilityError");
      assert.strictEqual(error.message, "Machine preflight timed out");
      assert.deepStrictEqual(
        error.progress,
        Option.some(
          HarnessProgress.make({
            passed: [TEST_AGENT.brain],
            decisions: [],
            failed: Option.none(),
            models: claudeModels,
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, fakeProviders(), twoKeyAddress)));
  });

  /** A Gateway with an Anthropic API key and a ChatGPT login for OpenAI. */
  const twoSlots = (machine: ReturnType<typeof fakeMachine>) =>
    fakeGateway(machine, {
      [anthropic.slot]: LlmProvider.make({
        upstream: Option.none(),
        credential: ApiKey.make({ key: Redacted.make("sk-ant-api03-for-executor-tests") }),
      }),
      [openai.slot]: LlmProvider.make({
        upstream: Option.some(CredentialUpstream.make("https://chatgpt.com/backend-api/codex")),
        credential: ChatGptLogin.make({
          authFile: HostFilePath.make("/var/lib/usine-gateway/chatgpt/auth.json"),
          tokenUrl: CredentialUpstream.make("https://auth.openai.com/oauth/token"),
        }),
      }),
    });
  const twoSlotRuntime = (
    machine: ReturnType<typeof fakeMachine>,
    gateway: ReturnType<typeof fakeGateway>,
  ) =>
    gatewayRuntime(machine, mintingProvider(), gateway, {
      address: gatewayAddress({ llmProviders: [anthropic.slot, openai.slot] }),
    });

  it.effect("lists the subscription catalog of Codex through its own slot of the Gateway", () => {
    const machine = fakeMachine();
    machine.state.models = { codex: ["gpt-5.6-sol"] };
    const gateway = twoSlots(machine);
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const report = yield* executor.preflight(WORKER, [codex], 1);
      assert.deepStrictEqual(report.models, codexModels);
      const lines = machine.state.calls.map(({ line }) => line);
      const list = lines.findIndex(startsModelList);
      const configuration = `${TEMPORARY_HOME}/config.toml`;
      const written = lines.findIndex((line) => line.includes(`'${configuration}'`));
      const removed = lines.findIndex((line) =>
        remoteWords(line).join(" ").endsWith(`rm -rf ${TEMPORARY_HOME}`),
      );
      assert(written >= 0 && written < list, "the configuration is there for the list");
      assert(removed > list, "and removed after it");
      const config = machine.state.files.get(configuration);
      assert.include(config, 'base_url = "http://llm.gw.test/openai-responses/v1"');
      assert.include(config, 'model_catalog_url = "http://llm.gw.test/openai-responses/v1/models"');
      assert.include(config, 'env_key = "USINE_GATEWAY_TOKEN"');
      const environment = machine.state.calls[list]?.stdinEnvironment;
      assert.strictEqual(environment?.CODEX_HOME, TEMPORARY_HOME);
      const claims = yield* claimsOf(environment?.USINE_GATEWAY_TOKEN ?? "");
      const [attach, detach] = gateway.calls.filter(({ method }) => method !== "GET");
      assert.deepStrictEqual(
        attach?.body,
        Option.some({
          worker: WORKER,
          repository: "usine/preflight",
          credential: { _tag: "AnonymousCredential" as const },
          expiresAt: "1970-01-01T00:05:00.000Z",
        }),
      );
      assert.deepStrictEqual(
        [detach?.method, detach?.path],
        ["DELETE", `/v1/attachments/${claims.attachment}`],
      );
      const left = yield* attachmentsInForce;
      assert.deepStrictEqual(left, []);
    }).pipe(Effect.scoped, Effect.provide(twoSlotRuntime(machine, gateway)));
  });

  it.effect(
    "keeps the caller token of a list that is being read, which expires if it can't be detached",
    () => {
      const machine = fakeMachine();
      machine.state.models = { claude: OFFERED };
      const gateway = fakeGateway(machine);
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const context = yield* Effect.context<Attachments>();
        let kept = 0;
        machine.state.whileListing = Effect.gen(function* () {
          // The first Attempt on the Worker detaches what an earlier process left.
          yield* executor.prepare(request).pipe(Effect.scoped, Effect.orDie);
          const attached = yield* attachmentsInForce;
          kept = attached.length;
          for (const { id } of attached) gateway.switches.refusedDetaches.add(id);
        }).pipe(Effect.provideContext(context));
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
        assert.deepStrictEqual(report.models, claudeModels);
        assert.strictEqual(kept, 1);
        yield* TestClock.adjust("4 minutes");
        const before = yield* attachmentsInForce;
        assert.lengthOf(before, 1);
        yield* TestClock.adjust("1 minute");
        const after = yield* attachmentsInForce;
        assert.deepStrictEqual(after, []);
      }).pipe(Effect.scoped, Effect.provide(gatewayRuntime(machine, mintingProvider(), gateway)));
    },
  );

  it.effect("keeps a caller token that the Gateway stored before the executor got it", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED };
    const gateway = fakeGateway(machine);
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const context = yield* Effect.context<Attachments>();
      const listings = () =>
        gateway.calls.filter(({ method, path }) => `${method} ${path}` === "GET /v1/attachments")
          .length;
      const reclaiming = yield* Deferred.make<void>();
      let kept = 0;
      let listed = 0;
      machine.state.whileListing = attachmentsInForce.pipe(
        Effect.map((attached) => {
          kept = attached.length;
        }),
        Effect.provideContext(context),
      );
      let preparing = Option.none<Fiber.Fiber<void>>();
      gateway.switches.beforeAttachResponse = Effect.gen(function* () {
        gateway.switches.beforeAttachResponse = Effect.void;
        // The first Attempt on the Worker detaches what an earlier process left. It has to wait for
        // the response. Without that wait, it lists the attachments in the next scheduler turn.
        const attempt = yield* executor
          .prepare(request)
          .pipe(
            Effect.scoped,
            Effect.asVoid,
            Effect.orDie,
            signalSpan("SshExecutor.detachLeftoverAttachments", reclaiming),
            Effect.forkDetach,
          );
        preparing = Option.some(attempt);
        yield* Deferred.await(reclaiming);
        yield* Effect.repeat(Effect.yieldNow, { times: 4 });
        listed = listings();
      });
      const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      assert.deepStrictEqual(report.models, claudeModels);
      assert.strictEqual(kept, 1, "the token works while the harness lists its models");
      assert(Option.isSome(preparing));
      yield* Fiber.join(preparing.value);
      assert.isAbove(
        listings(),
        listed,
        "the Attempt looks for leftovers once the executor has the token",
      );
      const left = yield* attachmentsInForce;
      assert.deepStrictEqual(left, []);
    }).pipe(Effect.scoped, Effect.provide(gatewayRuntime(machine, mintingProvider(), gateway)));
  });

  it.effect("keeps the lists read before a harness fails, which gets no caller token", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED };
    machine.state.codexVersion = "codex-cli 0.150.0";
    const gateway = twoSlots(machine);
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const error = yield* executor
        .preflight(WORKER, [TEST_AGENT.brain, codex], 1)
        .pipe(Effect.flip);
      assert(error._tag === "WorkerCapabilityError");
      assert.strictEqual(error.capability, "toolchain");
      assert.deepStrictEqual(error.progress, claudeListed);
      assert.lengthOf(
        gateway.calls.filter(({ method }) => method === "POST"),
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(twoSlotRuntime(machine, gateway)));
  });

  it.effect("keeps the lists read before the Gateway refuses a login's host", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED, codex: ["gpt-5.6-sol"] };
    machine.state.refusedHosts.add("chatgpt.com");
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const error = yield* executor
        .preflight(WORKER, [TEST_AGENT.brain, codex], 1)
        .pipe(Effect.flip);
      assert(error._tag === "WorkerCapabilityError");
      assert.strictEqual(error.capability, "gateway");
      assert.deepStrictEqual(error.progress, claudeListed);
    }).pipe(
      Effect.scoped,
      Effect.provide(gatewayRuntime(machine, mintingProvider(), fakeGateway(machine))),
    );
  });

  it.effect("lists the models of a decision brain's provider, which never fails the check", () => {
    const machine = fakeMachine();
    machine.state.models = { claude: OFFERED, codex: ["gpt-5.6-sol"] };
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const check = executor.preflight(WORKER, [TEST_AGENT.brain], 1, "pull", [
        TEST_AGENT.brain,
        codex,
      ]);
      const report = yield* check;
      assert.deepStrictEqual(report.models, [...claudeModels, ...codexModels]);
      assert.lengthOf(
        listCalls(machine).filter(({ line }) => line.includes("'claude'")),
        1,
        "the decision brain with the primary brain's provider needs no list of its own",
      );
      machine.state.codexVersion = "codex-cli 0.150.0";
      const unsupported = yield* check;
      assert.deepStrictEqual(unsupported.models, claudeModels);
    }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
  });

  it.effect(
    "reports a model that OpenCode doesn't list, and refuses it when it prepares an Attempt",
    () => {
      const machine = fakeMachine();
      const go = (id: string, enabled: boolean) => ({
        id,
        providerID: opencodeGo.id,
        enabled,
        variants: [{ id: "low" }],
      });
      machine.state.models = { opencode: [go("glm-5.3", true), go("glm-off", false)] };
      const brain = (model: string, effort: BrainSpec["effort"] = "low") =>
        BrainSpec.make({
          harness: Harness.make("opencode"),
          model: ModelId.make(`${opencodeGo.id}/${model}`),
          effort,
        });
      const gateway = fakeGateway(machine, openCodeGoProviders("go-key"));
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const prepare = (selected: BrainSpec) =>
          executor
            .prepare(
              CheckoutRequest.make({
                ...request,
                agent: Agent.make({ ...TEST_AGENT, brain: selected }),
              }),
            )
            .pipe(Effect.scoped, Effect.flip);
        const report = yield* executor.preflight(WORKER, [brain("glm-missing")], 1);
        assert.deepStrictEqual(report.models, [
          HarnessModels.make({
            harness: Harness.make("opencode"),
            provider: opencodeGo.id,
            models: [ModelId.make(`${opencodeGo.id}/glm-5.3`)],
          }),
        ]);
        assert.isEmpty(
          gateway.calls.filter(({ method }) => method === "POST"),
          "OpenCode lists its models without a credential",
        );
        const missing = yield* prepare(brain("glm-missing"));
        assert.include(missing.message, 'OpenCode has no model "glm-missing"');
        const refused: ReadonlyArray<readonly [BrainSpec, string]> = [
          [brain("glm-off"), "turned it off"],
          [brain("glm-5.3", "high"), "has no variant for effort high"],
        ];
        for (const [selected, reason] of refused) {
          const checked = yield* executor.preflight(WORKER, [selected], 1).pipe(Effect.flip);
          const prepared = yield* prepare(selected);
          for (const error of [checked, prepared]) {
            assert(error._tag === "WorkerCapabilityError");
            assert.include(error.message, reason);
          }
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntime(machine, mintingProvider(), gateway, {
            address: gatewayAddress({ llmProviders: [opencodeGo.slot] }),
          }),
        ),
      );
    },
  );
});
