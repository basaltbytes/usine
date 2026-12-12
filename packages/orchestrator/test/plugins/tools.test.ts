import { NodeCrypto } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { PluginEntries } from "@usine/config/plugin";
import { ChildSessionBudget } from "@usine/core/agent/session";
import { AttemptId, AttemptTask } from "@usine/core/attempt";
import { RunSpec } from "@usine/core/attempt/channel";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ToolCalls } from "@usine/engine/effects";
import { AttemptTools } from "@usine/executor";
import { manifestJson } from "@usine/plugin/manifest";
import { PluginSecrets, SecretId } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import {
  ToolName,
  ToolRefusedError,
  ToolHandlers,
  type ToolHandler,
  type ToolSpec,
} from "@usine/plugin/tool";
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Option, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor } from "../../src/plugins/supervisor.ts";
import { attemptToolsLayer } from "../../src/tools.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { developer } from "../support/task.ts";
import { instanceWith, repository, supervisedRuntime, testPlugin } from "./support.ts";

const read = ToolName.make("test.read");
const act = ToolName.make("test.act");
const parameters = Schema.Struct({ project: Schema.String });
const bounds = Schema.Struct({ projects: Schema.Array(Schema.String) });
const spec: ToolSpec = {
  name: read,
  description: "Read a project",
  parameters,
  result: Schema.String,
  streams: "any",
  acts: false,
  bounds: Option.none(),
};
const tools = [spec, { ...spec, name: act, acts: true, bounds: Option.some(bounds) }];
const token = SecretId.make("token");
const secret = "fixture-secret-1641";
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
});

it.effect("publishes data schemas and rejects a plugin with unmatched tools", () =>
  Effect.gen(function* () {
    const plugin = testPlugin("test", { streams: [], tools, layer: Sources.none });
    const manifest = yield* manifestJson(plugin);
    assert.isDefined(manifest.tools?.[1]?.bounds?.properties);
    assert.isDefined(manifest.tools?.[0]?.parameters.properties);
    assert.isFalse(Schema.is(ToolName)("test." + "a".repeat(44)));
    const instance = yield* instanceWith([]);
    yield* Effect.gen(function* () {
      yield* Effect.forkScoped((yield* PluginSupervisor).run);
      yield* settle;
      const failures = yield* (yield* SourceFailures).current;
      assert.include(failures[0]?.failure.message ?? "", "Missing handler for test.read");
    }).pipe(Effect.provide(supervisedRuntime([plugin], instance).layer));
  }).pipe(Effect.scoped),
);

const run = RunSpec.make({
  attemptId: AttemptId.make("one"),
  repository,
  revision: RepositoryRevision.make("main"),
  baseCommit: CommitSha.make("a".repeat(40)),
  payload: { event: "ping" },
  task: AttemptTask.make("Test"),
  agent: developer,
  maxChildren: ChildSessionBudget.make(3),
  resume: Option.none(),
  preparedAt: Option.none(),
  botLogin: Option.none(),
});

it.effect("binds tools per attempt and supervises plugin calls with the server credential", () =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const plugin = testPlugin("test", {
      streams: [],
      tools,
      secrets: [{ id: token, description: "Test token", required: true }],
      layer: Layer.merge(
        Sources.none,
        Layer.effect(
          ToolHandlers,
          Effect.gen(function* () {
            const credential = yield* (yield* PluginSecrets).get(token);
            const handler: ToolHandler<typeof parameters.Type, string, typeof bounds.Type> = {
              call: ({ project }, context) =>
                Effect.gen(function* () {
                  assert(Option.isSome(credential));
                  assert.equal(Redacted.value(credential.value), secret);
                  assert.deepEqual(context.payload, { event: "ping" });
                  if (
                    Option.isSome(context.bounds) &&
                    !context.bounds.value.projects.includes(project)
                  )
                    return yield* ToolRefusedError.make({ message: "Project refused" });
                  if (project === "slow") {
                    yield* Deferred.succeed(waiting, undefined);
                    return yield* Effect.never;
                  }
                  if (project === "defect") return yield* Effect.die(new Error(secret));
                  return project === "large" ? "é".repeat(14000) : project;
                }),
            };
            return new Map([
              [read, handler],
              [act, handler],
            ]);
          }),
        ),
      ),
    });
    const base = yield* instanceWith([]);
    const plugins = yield* Schema.decodeEffect(PluginEntries)({
      test: { secrets: { token: "TEST_TOKEN" } },
    });
    const instance = LoadedInstance.make({
      ...base,
      config: UsineConfig.make({ ...base.config, plugins }),
    });
    const { layer } = supervisedRuntime(
      [plugin],
      instance,
      [],
      undefined,
      PluginSettingsSource.configured.pipe(Layer.provide(fixedInstanceLayer(instance))),
    );
    const counts = new Map<AttemptId, number>();
    const recorded: string[] = [];
    const storage = Layer.succeed(ToolCalls)({
      count: (attempt) =>
        Effect.sync(() => {
          const count = (counts.get(attempt) ?? 0) + 1;
          counts.set(attempt, count);
          return {
            count,
            runId: RunId.make("test"),
            loopName: LoopName.make("loop"),
            itemKey: ItemKey.make("key"),
          };
        }),
      record: (action, invoke) =>
        Effect.sync(() => recorded.push(action.key)).pipe(Effect.andThen(invoke)),
      lookup: () => Effect.succeedNone,
    });
    const bound = attemptToolsLayer.pipe(
      Layer.provideMerge(layer),
      Layer.provide([storage, NodeCrypto.layer]),
    );
    yield* Effect.gen(function* () {
      const supervisor = yield* Effect.forkScoped((yield* PluginSupervisor).run);
      yield* settle;
      const bind = yield* AttemptTools;
      const empty = yield* bind(run);
      assert.deepEqual(empty.tools, []);
      const select = (project: string) =>
        RunSpec.make({
          ...run,
          attemptId: AttemptId.make(project),
          toolBudget: 3,
          tools: [read, { use: act, with: { projects: [project] } }],
        });
      const stored = yield* Schema.encodeEffect(RunSpec)(select("a"));
      const first = yield* bind(select("a"));
      const second = yield* bind(select("b"));
      const [reader, a] = first.tools;
      const b = second.tools[1];
      assert(reader !== undefined && a !== undefined && b !== undefined);
      assert.equal(reader.description, "test.read: Read a project");
      const input = { project: "b" };
      const readResult = yield* reader.call(input, Option.none());
      assert.deepEqual(readResult, { text: "b", isError: false });
      assert.deepEqual(recorded, []);
      assert.isTrue((yield* a.call(input, Option.none(), "replayable")).isError);
      assert.deepEqual(recorded, []);
      assert.equal((yield* a.call(input, Option.some("call"))).text, "Project refused");
      assert.equal((yield* b.call(input, Option.some("call"))).text, "b");
      assert.deepEqual(recorded, ["tool:a:call", "tool:b:call"]);
      const restored = yield* Schema.decodeEffect(RunSpec)(stored);
      const [again] = (yield* bind(restored)).tools;
      assert(again !== undefined);
      assert.equal(
        (yield* again.call(input, Option.none())).text,
        "This attempt has used its budget of 3 tool calls. Finish with what you have.",
      );
      const [unlimited] = (yield* bind(RunSpec.make({ ...run, tools: [read] }))).tools;
      assert(unlimited !== undefined);
      const large = yield* unlimited.call({ project: "large" }, Option.none());
      assert.isTrue(large.isError);
      assert.include(large.text, "truncated");
      assert.isAtMost(new TextEncoder().encode(large.text).length, 24000);
      const died = yield* unlimited.call({ project: "defect" }, Option.none());
      assert.isTrue(died.isError);
      assert.notInclude(died.text, secret);
      const slow = yield* unlimited.call({ project: "slow" }, Option.none()).pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      yield* TestClock.adjust("30 seconds");
      assert.include((yield* Fiber.join(slow)).text, "timed out");
      const failures = yield* (yield* SourceFailures).current;
      assert.equal(failures[0]?.failure.code, "usine.plugin_handler_failed");
      assert.equal((yield* unlimited.call(input, Option.none())).text, "b");
      const [defaults] = (yield* bind(
        RunSpec.make({ ...run, attemptId: AttemptId.make("defaults"), tools: [read] }),
      )).tools;
      assert(defaults !== undefined);
      for (let count = 1; count <= 200; count++)
        assert.equal((yield* defaults.call(input, Option.none())).text, "b");
      assert.include((yield* defaults.call(input, Option.none())).text, "budget of 200");
      yield* Fiber.interrupt(supervisor);
      assert.include((yield* b.call(input, Option.some("stopped"))).text, "isn't running");
    }).pipe(
      Effect.provide(
        Layer.merge(
          bound,
          ConfigProvider.layer(ConfigProvider.fromUnknown({ TEST_TOKEN: secret })),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);
