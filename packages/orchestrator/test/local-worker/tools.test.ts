import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { harnessesLive } from "@usine/agents/harness/node";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile } from "@usine/config/loop";
import { PluginEntries } from "@usine/config/plugin";
import { InstanceDirectory } from "@usine/core/instance";
import { StreamName } from "@usine/core/plugin";
import { layer as coordinator, StubChildren } from "@usine/durable/testing";
import { EffectApplications, LoopEffects, ToolCalls } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { TranscriptAllQuery } from "@usine/engine/transcript";
import { hostLoginLockLayer } from "@usine/executor";
import { GitHubItemHistory } from "@usine/github/item-history";
import { PluginSecrets, SecretId } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import { ToolName, ToolHandlers } from "@usine/plugin/tool";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Schedule,
  Option,
  Redacted,
  Schema,
} from "effect";
import { layer as localLayer } from "../../src/local.ts";
import { RunGitHubChanges } from "../../src/operator/github-changes/github-changes.ts";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { attemptToolsLayer } from "../../src/tools.ts";
import { pongLoop, instanceWith, testPlugin, supervisedRuntime } from "../plugins/support.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { testAppLayer } from "../support/github-app.ts";
import { alwaysHoldsLayer } from "../support/polling.ts";
import { catalogPools } from "../support/pools.ts";
import { schedulerTestLayer } from "../support/sources.ts";
import {
  config,
  credentialLayer,
  harnessReady,
  makeRemote,
  submission,
  waitFor,
  LIVE_TEST_TIMEOUT,
} from "./support.ts";

it.live(
  "keeps the plugin credential on the server while a delegated child reads and acts",
  () =>
    Effect.gen(function* () {
      const secret = "fixture-only-secret-1641";
      const token = SecretId.make("token");
      const read = ToolName.make("test.read");
      const act = ToolName.make("test.act");
      const server = process.pid;
      let actions = 0;
      const plugin = testPlugin("test", {
        streams: [],
        secrets: [{ id: token, description: "Token", required: true }],
        tools: [read, act].map((name) => ({
          name,
          description: "Test",
          parameters: Schema.JsonObject,
          result: Schema.String,
          acts: name === act,
          streams: "any",
          bounds: Option.none(),
        })),
        layer: Layer.merge(
          Sources.none,
          Layer.effect(
            ToolHandlers,
            Effect.gen(function* () {
              const value = yield* (yield* PluginSecrets).get(token);
              return new Map(
                [read, act].map((name) => [
                  name,
                  {
                    call: () =>
                      Effect.sync(() => {
                        assert.equal(process.pid, server);
                        assert(Option.isSome(value));
                        assert.equal(Redacted.value(value.value), secret);
                        if (name === act) actions++;
                        return "ok";
                      }),
                  },
                ]),
              );
            }),
          ),
        ),
      });
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-tool-worker-" });
      const directory = InstanceDirectory.make(root);
      const remote = yield* makeRemote(root);
      const input = submission(1);
      const loop = LoopFile.make({
        ...pongLoop(StreamName.make("github.issue")),
        name: input.loop,
        tools: [read, act],
        toolBudget: 3,
      });
      const base = yield* instanceWith([loop]);
      const plugins = yield* Schema.decodeEffect(PluginEntries)({
        test: { secrets: { token: "SERVER_TOKEN" } },
      });
      const configuration = yield* config;
      const instance = LoadedInstance.make({
        ...base,
        config: UsineConfig.make({ ...configuration, plugins }),
      });
      const current = fixedInstanceLayer(instance);
      const { layer } = supervisedRuntime(
        [plugin],
        instance,
        [],
        undefined,
        PluginSettingsSource.configured.pipe(Layer.provide(current)),
      );
      const database = localSqliteLayer(directory);
      const tools = attemptToolsLayer.pipe(
        Layer.provide(ToolCalls.layer.pipe(Layer.provide(database))),
        Layer.provide(layer),
      );
      const engine = localLayer(
        directory,
        configuration,
        [],
        { repositoryUrl: () => remote, harnessReadiness: harnessReady },
        database,
      ).pipe(
        Layer.provide(credentialLayer),
        Layer.provide([
          current,
          alwaysHoldsLayer,
          LoopEffects.none,
          schedulerTestLayer,
          catalogPools,
        ]),
        Layer.provideMerge(coordinator()),
        Layer.provide(tools),
        Layer.provideMerge(testAppLayer),
        Layer.provide(harnessesLive),
        Layer.provide(hostLoginLockLayer),
      );
      const runtime = RunGitHubChanges.layer.pipe(
        Layer.provide(Layer.mock(GitHubItemHistory)({})),
        Layer.provideMerge(engine),
        Layer.provideMerge(layer),
      );
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        const sources = yield* TriggerSources;
        yield* sources.attached.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("10 millis"),
            until: (names) => names.has(plugin.name),
          }),
          Effect.timeout("15 seconds"),
        );
        const runs = yield* RunEngine;
        const accepted = yield* runs.submit(input);
        assert(accepted._tag === "Claimed");
        const child = yield* (yield* StubChildren).next.pipe(Effect.timeout("15 seconds"));
        const [reader, writer] = child.request.hostTools?.tools ?? [];
        assert(reader !== undefined && writer !== undefined);
        assert.deepEqual([reader.name, writer.name], [read, act]);
        const answer = yield* reader.call({}, Option.some("read"));
        assert.deepEqual(answer, { text: "ok", isError: false });
        for (let i = 0; i < 2; i++) {
          const response = yield* writer.call(
            { project: "api" },
            Option.some("same"),
            "replayable",
          );
          assert.deepEqual(response, answer);
        }
        assert.equal(actions, 1);
        const past = yield* reader.call({}, Option.some("more"));
        assert.include(past.text, "budget of 3");
        const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
        const environmentText = yield* encode(child.request.environment);
        assert.notInclude(environmentText, secret);
        const files = yield* fs.readDirectory(child.request.cwd, { recursive: true });
        for (const file of files) {
          const path = child.request.cwd + "/" + file;
          if ((yield* fs.stat(path)).type === "File") {
            const contents = yield* fs.readFileString(path);
            assert.notInclude(contents, secret);
          }
        }
        yield* child.reply(answer.text);
        const snapshot = yield* waitFor(runs, accepted.runId, "Succeeded");
        const [attempt] = snapshot.attempts;
        assert(attempt !== undefined);
        const transcript = yield* runs.transcript(
          TranscriptAllQuery.make({ attemptId: attempt.id }),
        );
        const transcriptText = yield* encode(transcript);
        assert.notInclude(transcriptText, secret);
        const rows = yield* (yield* EffectApplications).history([attempt.id]);
        assert.equal(rows.length, 1);
        const view = yield* (yield* RunGitHubChanges).read([], accepted.runId);
        const [change] = view.attempts[0]?.changes ?? [];
        assert(change?._tag === "ToolAction");
        assert.equal(change.tool, act);
        assert.equal(change.state, "applied");
        assert.deepEqual(change.args, { project: "api" });
      }).pipe(
        Effect.provide(
          Layer.merge(
            runtime,
            ConfigProvider.layer(ConfigProvider.fromUnknown({ SERVER_TOKEN: secret })),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  LIVE_TEST_TIMEOUT,
);
