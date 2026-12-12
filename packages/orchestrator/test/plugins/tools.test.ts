import { NodeCrypto } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { PluginEntries } from "@usine/config/plugin";
import { ChildSessionBudget } from "@usine/core/agent/session";
import { AttemptId, AttemptTask } from "@usine/core/attempt";
import { RunSpec } from "@usine/core/attempt/channel";
import { ItemKey, ItemRef } from "@usine/core/item";
import { PluginName } from "@usine/core/plugin";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { AttemptNotFoundError, ToolCalls } from "@usine/engine/effects";
import { EnginePersistenceError, RunNotFoundError } from "@usine/engine/engine";
import { AttemptTools } from "@usine/executor";
import { manifestJson } from "@usine/plugin/manifest";
import { PluginSecrets, SecretId } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import {
  ToolName,
  ToolRefusedError,
  ToolHandlers,
  toolHandlers,
  type ToolHandler,
  type ToolSpec,
} from "@usine/plugin/tool";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Redacted,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { admitPlugins } from "../../src/plugins/registry.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor } from "../../src/plugins/supervisor.ts";
import { attemptToolsLayer } from "../../src/tools.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { developer } from "../support/task.ts";
import {
  instanceWith,
  pingStream,
  repository,
  supervisedRuntime,
  testPlugin,
  testSource,
} from "./support.ts";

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
    const foreign = testPlugin("other", { tools: [spec] });
    const { refused } = yield* admitPlugins([foreign], new Set());
    assert.include(refused[0]?.message ?? "", "Invalid or duplicate tool name test.read");
    for (const [group, member] of [
      ["mcp", "read"],
      ["test", "mcp"],
      ["test", "mcp__read"],
    ] as const) {
      const name = ToolName.make(`${group}.${member}`);
      const reserved = testPlugin(group, { streams: [], tools: [{ ...spec, name }] });
      const result = yield* admitPlugins([reserved], new Set());
      assert.include(result.refused[0]?.message ?? "", `Invalid or duplicate tool name ${name}`);
    }
    const extra = ToolName.make("extra.read");
    const undeclared = testPlugin("extra", {
      streams: [],
      layer: Layer.merge(
        Sources.none,
        toolHandlers(new Map([[extra, { call: () => Effect.succeed("unexpected") }]])),
      ),
    });
    const instance = yield* instanceWith([]);
    yield* Effect.gen(function* () {
      yield* Effect.forkScoped((yield* PluginSupervisor).run);
      yield* settle;
      const failures = yield* (yield* SourceFailures).current;
      const failure = (name: string) =>
        failures.find(({ plugin }) => plugin === name)?.failure.message ?? "";
      assert.include(failure("test"), "Missing handler for test.read");
      assert.include(failure("extra"), "Undeclared tool extra.read");
    }).pipe(Effect.provide(supervisedRuntime([plugin, undeclared], instance).layer));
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

it.effect("distinguishes missing attempts and runs from tool storage failures", () =>
  Effect.gen(function* () {
    const plugin = testPlugin("test", { tools: [spec] });
    const instance = yield* instanceWith([]);
    const { layer } = supervisedRuntime([plugin], instance);
    const call = Effect.gen(function* () {
      const bind = yield* AttemptTools;
      const [tool] = (yield* bind(RunSpec.make({ ...run, tools: [read] }))).tools;
      assert(tool !== undefined);
      return yield* tool.call({ project: "api" }, Option.none());
    });
    for (const [failure, text, logsError] of [
      [AttemptNotFoundError.make({ attemptId: run.attemptId }), "Unknown attempt", false],
      [RunNotFoundError.make({ runId: RunId.make("missing") }), "Unknown run", false],
      [
        EnginePersistenceError.make({ operation: "record a plugin tool call", cause: "locked" }),
        "Could not record this tool call",
        true,
      ],
    ] as const) {
      const storage = Layer.succeed(ToolCalls)({
        count: () => Effect.fail(failure),
        record: (_, invoke) => invoke,
        lookup: () => Effect.succeedNone,
      });
      const levels: string[] = [];
      const logger = Logger.make<unknown, void>(({ logLevel }) => {
        levels.push(logLevel);
      });
      const answer = yield* call.pipe(
        Effect.withLogger(logger),
        Effect.provide(attemptToolsLayer.pipe(Layer.provide([layer, storage, NodeCrypto.layer]))),
      );
      assert.deepEqual(answer, { text, isError: true });
      assert.equal(levels.includes("Error"), logsError);
    }
  }),
);

it.effect("binds tools per attempt and supervises plugin calls with the server credential", () =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const items: Array<Option.Option<ItemRef>> = [];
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
                  if (project === "item") items.push(context.item);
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
    const stream = pingStream("other.ping");
    const notification = pingStream("other.notification");
    const otherRead = ToolName.make("other.read");
    const otherSecret = "other-fixture-secret";
    const source = PluginName.make("other");
    const other = testPlugin(source, {
      streams: [{ ...stream, subject: "item" }, notification],
      tools: [{ ...spec, name: otherRead }],
      secrets: [{ id: token, description: "Other token", required: true }],
      layer: Layer.merge(
        Layer.succeed(Sources, {
          source: Option.some(
            testSource([stream.name, notification.name], undefined, {
              current: Option.some(() => Effect.never),
              describe: (key, name) =>
                ItemRef.make({
                  key,
                  source,
                  stream: name,
                  label: "Other issue",
                  url: Option.none(),
                }),
            }),
          ),
        }),
        Layer.effect(
          ToolHandlers,
          Effect.gen(function* () {
            yield* Effect.sleep("35 seconds");
            const credential = yield* (yield* PluginSecrets).get(token);
            const handler: ToolHandler = {
              call: () =>
                Effect.sync(() => {
                  assert(Option.isSome(credential));
                  assert.equal(Redacted.value(credential.value), otherSecret);
                  return "other";
                }),
            };
            return new Map([[otherRead, handler]]);
          }),
        ),
      ),
    });
    const base = yield* instanceWith([]);
    const plugins = yield* Schema.decodeEffect(PluginEntries)({
      test: { secrets: { token: "TEST_TOKEN" } },
      other: { secrets: { token: "OTHER_TOKEN" } },
    });
    const instance = LoadedInstance.make({
      ...base,
      config: UsineConfig.make({ ...base.config, plugins }),
    });
    const { layer } = supervisedRuntime(
      [plugin, other],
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
      const bind = yield* AttemptTools;
      const selection = RunSpec.make({
        ...run,
        tools: [otherRead, read],
        toolStream: Option.some(stream.name),
      });
      const [otherTool, itemTool] = (yield* bind(selection)).tools;
      assert(otherTool !== undefined && itemTool !== undefined);
      const unavailable = yield* otherTool
        .call({ project: "api" }, Option.none())
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      const stopped = yield* Fiber.join(unavailable);
      assert.deepEqual(stopped, { text: "The other plugin isn't running", isError: true });
      const startupFailures = yield* (yield* SourceFailures).current;
      assert.deepEqual(startupFailures, []);
      const supervisor = yield* Effect.forkScoped((yield* PluginSupervisor).run);
      const starting = yield* otherTool
        .call({ project: "api" }, Option.none())
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("35 seconds");
      const started = yield* Fiber.join(starting);
      assert.deepEqual(started, { text: "other", isError: false });
      const [notificationTool] = (yield* bind(
        RunSpec.make({
          ...run,
          attemptId: AttemptId.make("notification"),
          tools: [read],
          toolStream: Option.some(notification.name),
        }),
      )).tools;
      assert(notificationTool !== undefined);
      for (const tool of [itemTool, notificationTool]) {
        const answer = yield* tool.call({ project: "item" }, Option.none());
        assert.deepEqual(answer, { text: "item", isError: false });
      }
      const [item, absent] = items;
      assert(item !== undefined && Option.isSome(item));
      assert.equal(item.value.key, "key");
      assert.equal(item.value.source, "other");
      assert.equal(item.value.label, "Other issue");
      assert.deepEqual(absent, Option.none());
      const empty = yield* bind(run);
      assert.deepEqual(empty.tools, []);
      const select = (project: string) =>
        RunSpec.make({
          ...run,
          attemptId: AttemptId.make(project),
          toolBudget: 3,
          tools: [read, { use: act, with: { projects: [project] } }],
        });
      const invalid = (yield* bind(select("invalid"))).tools[1];
      const [changedBounds, removedBounds] = (yield* bind(
        RunSpec.make({
          ...run,
          tools: [
            { use: act, with: { projects: ["api"], extra: true } },
            { use: read, with: { projects: ["api"] } },
          ],
        }),
      )).tools;
      assert(invalid !== undefined);
      for (const input of [{ project: 1 }, { project: "api", extra: true }, {}] as const) {
        const answer = yield* invalid.call(input, Option.none());
        assert.isTrue(answer.isError);
        assert.notInclude(answer.text, "Project refused");
      }
      for (const tool of [changedBounds, removedBounds]) {
        assert(tool !== undefined);
        const answer = yield* tool.call({ project: "api" }, Option.none());
        assert.deepEqual(answer, { isError: true, text: "Invalid tool bounds" });
      }
      assert.include((yield* invalid.call({ project: "api" }, Option.none())).text, "budget of 3");
      assert.deepEqual(recorded, []);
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
      const logs: unknown[] = [];
      const logger = Logger.make<unknown, void>(({ message }) => {
        logs.push(message);
      });
      const refused = yield* a
        .call(input, Option.none(), "replayable")
        .pipe(Effect.withLogger(logger));
      assert.isTrue(refused.isError);
      assert.include(refused.text, "requires a tool use ID");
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
      assert.isFalse(large.isError);
      assert.include(large.text, "truncated");
      assert.isAtMost(new TextEncoder().encode(large.text).length, 24000);
      const died = yield* unlimited
        .call({ project: "defect" }, Option.none())
        .pipe(Effect.withLogger(logger));
      assert.isTrue(died.isError);
      assert.notInclude(died.text, secret);
      const [failure] = yield* (yield* SourceFailures).current;
      assert.equal(failure?.failure.code, "usine.plugin_handler_failed");
      const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
      const diagnostics = yield* encode({ logs, failure });
      assert.include(diagnostics, "Plugin handler crashed");
      assert.include(diagnostics, refused.text);
      assert.notInclude(diagnostics, secret);
      const slow = yield* unlimited.call({ project: "slow" }, Option.none()).pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      yield* TestClock.adjust("30 seconds");
      const timedOutRead = yield* Fiber.join(slow);
      assert.deepEqual(timedOutRead, {
        isError: true,
        text: "test.read timed out after 30 seconds",
      });
      const acting = (yield* bind(select("slow"))).tools[1];
      assert(acting !== undefined);
      const slowAction = yield* acting
        .call({ project: "slow" }, Option.some("timeout"))
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      const timedOutAction = yield* Fiber.join(slowAction);
      assert.deepEqual(timedOutAction, {
        isError: true,
        text: "test.act timed out after 30 seconds; it may have applied",
      });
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
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ TEST_TOKEN: secret, OTHER_TOKEN: otherSecret }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);
