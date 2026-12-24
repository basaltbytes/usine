// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import { anthropic, CredentialUpstream, openai } from "@usine/core/agent/provider";
import { ChatGptLogin, HostFilePath, LlmProvider } from "@usine/gateway";
import { Effect, Layer, Option } from "effect";
import { Executor, WorkerMachines } from "../../src/executor.ts";
import { startsModelList } from "../handles.ts";
import {
  attachmentsInForce,
  fakeGateway,
  gatewayAddress,
  gatewayRuntime,
} from "./gateway/support.ts";
import { fakeProviders } from "./provisioner/fake-providers.ts";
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

const codex = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: "low",
});

/** Returns the calls that started a harness to list its models. */
const listCalls = (machine: ReturnType<typeof fakeMachine>) =>
  machine.state.calls.filter(({ line }) => startsModelList(line));

describe("model lists of an SSH Worker's preflight", () => {
  it.effect("asks each harness once for its models with the machine's login", () => {
    const machine = fakeMachine();
    machine.state.claudeModels = OFFERED;
    const other = BrainSpec.make({ ...TEST_AGENT.brain, model: ModelId.make("claude-opus-5-6") });
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain, other], 1);
      assert.deepStrictEqual(report.models, claudeModels);
      assert.deepStrictEqual(
        listCalls(machine).map(({ stdinEnvironment }) => stdinEnvironment),
        [{}],
      );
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
    machine.state.claudeModels = OFFERED;
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.prepare(request);
      assert.deepStrictEqual(listCalls(machine), []);
    }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
  });

  it.effect("lists the models of a Gateway's credential with a caller token of its own", () => {
    const machine = fakeMachine();
    machine.state.claudeModels = OFFERED;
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
    machine.state.claudeModels = OFFERED;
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

  it.effect("removes the configuration that Codex needs to list the models of a Gateway", () => {
    const machine = fakeMachine();
    const gateway = fakeGateway(machine, {
      [openai.slot]: LlmProvider.make({
        upstream: Option.some(CredentialUpstream.make("https://chatgpt.com/backend-api/codex")),
        credential: ChatGptLogin.make({
          authFile: HostFilePath.make("/var/lib/usine-gateway/chatgpt/auth.json"),
          tokenUrl: CredentialUpstream.make("https://auth.openai.com/oauth/token"),
        }),
      }),
    });
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const report = yield* executor.preflight(WORKER, [codex], 1);
      assert.deepStrictEqual(report.models, []);
      const lines = machine.state.calls.map(({ line }) => line);
      const list = lines.findIndex(startsModelList);
      const written = lines.findIndex((line) => line.includes(`'${TEMPORARY_HOME}/config.toml'`));
      const removed = lines.findIndex((line) =>
        remoteWords(line).join(" ").endsWith(`rm -rf ${TEMPORARY_HOME}`),
      );
      assert(written >= 0 && written < list, "the configuration is there for the list");
      assert(removed > list, "and removed after it");
      assert.strictEqual(machine.state.calls[list]?.stdinEnvironment.CODEX_HOME, TEMPORARY_HOME);
      const left = yield* attachmentsInForce;
      assert.deepStrictEqual(left, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        gatewayRuntime(machine, mintingProvider(), gateway, {
          address: gatewayAddress({ llmProviders: [openai.slot] }),
        }),
      ),
    );
  });
});
