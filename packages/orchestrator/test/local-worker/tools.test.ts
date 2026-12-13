// @module-tag git
// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { harnessesLive } from "@usine/agents/harness/node";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile } from "@usine/config/loop";
import { PluginEntries } from "@usine/config/plugin";
import { InstanceDirectory } from "@usine/core/instance";
import { StreamName } from "@usine/core/plugin";
import { INTERRUPTED_TOOL_ACTION } from "@usine/core/tool";
import { sqliteAttemptJournalLayer } from "@usine/durable/coordinator/sqlite";
import { layer as coordinator, StubChildren } from "@usine/durable/testing";
import { EffectApplications, LoopEffects, ToolCalls } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { TranscriptAllQuery } from "@usine/engine/transcript";
import { hostLoginLockLayer } from "@usine/executor";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { GitHubItemHistory } from "@usine/github/item-history";
import sentry from "@usine/plugin-sentry";
import { HttpClient, HttpClientResponse } from "effect/http";
import { PluginSecrets, SecretId } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import { ToolName, ToolHandlers } from "@usine/plugin/tool";
import { ConfigProvider, Effect, FileSystem, Layer, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { layer as localLayer } from "../../src/local.ts";
import { RunGitHubChanges } from "../../src/operator/github-changes/github-changes.ts";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { PluginSupervisor } from "../../src/plugins/supervisor.ts";
import { attemptToolsLayer } from "../../src/tools.ts";
import { pongLoop, instanceWith, testPlugin, supervisedRuntime } from "../plugins/support.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { testAppLayer } from "../support/github-app.ts";
import { alwaysHoldsLayer, itemProjectionReaderLayer } from "../support/polling.ts";
import { catalogPools } from "../support/pools.ts";
import { sentryIssue } from "../support/sentry.ts";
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
  "keeps credentials on the server and restores the original tools, budget and actions after a loop edit",
  () =>
    Effect.gen(function* () {
      const secret = "fixture-only-secret-1641";
      const sentryToken = "fixture-only-sentry-credential";
      const getEvent = ToolName.make("sentry.get_event");
      const http = HttpClient.make((request, url) =>
        Effect.sync(() => {
          assert.strictEqual(request.headers.authorization, "Bearer " + sentryToken);
          const data = url.pathname.endsWith("/events/latest/")
            ? { filename: "api.ts" }
            : url.pathname.endsWith("/1/")
              ? sentryIssue()
              : [];
          return HttpClientResponse.fromWeb(request, Response.json(data));
        }),
      );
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
                        if (name === act) {
                          actions++;
                          return "é".repeat(14000);
                        }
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
        ...pongLoop(StreamName.make("sentry.issue")),
        name: input.loop,
        tools: [read, act, getEvent],
        toolBudget: 7,
      });
      const base = yield* instanceWith([loop]);
      const plugins = yield* Schema.decodeEffect(PluginEntries)({
        sentry: {
          organization: "acme",
          projects: ["api"],
          secrets: { token: "SENTRY_AUTH_TOKEN" },
        },
        test: { secrets: { token: "SERVER_TOKEN" } },
      });
      const configuration = yield* config;
      const database = localSqliteLayer(directory);
      const runtimeFor = (selected: LoopFile) => {
        const instance = LoadedInstance.make({
          ...base,
          loops: [selected],
          config: UsineConfig.make({ ...configuration, plugins }),
        });
        const current = fixedInstanceLayer(instance);
        const { layer } = supervisedRuntime(
          [plugin, sentry],
          instance,
          [],
          Layer.succeed(HttpClient.HttpClient, http),
          PluginSettingsSource.configured.pipe(Layer.provide(current)),
        );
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
            layer,
            MarcbachmannCelLayer,
            itemProjectionReaderLayer,
            catalogPools,
          ]),
          Layer.provideMerge(
            coordinator({ journal: sqliteAttemptJournalLayer.pipe(Layer.provide(database)) }),
          ),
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
        return Layer.merge(
          runtime,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ SERVER_TOKEN: secret, SENTRY_AUTH_TOKEN: sentryToken }),
          ),
        );
      };
      const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
      const { runId, action, attemptId } = yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        const runs = yield* RunEngine;
        const accepted = yield* runs.submit(input);
        assert(accepted._tag === "Claimed");
        const child = yield* (yield* StubChildren).next.pipe(Effect.timeout("15 seconds"));
        const [reader, writer, event] = child.request.hostTools?.tools ?? [];
        assert(reader !== undefined && writer !== undefined && event !== undefined);
        assert.strictEqual(event.name, getEvent);
        const trace = yield* event.call({ id: "1" }, Option.some("event"));
        assert.isFalse(trace.isError, trace.text);
        assert.include(trace.text, "api.ts");
        assert.notInclude(trace.text, sentryToken);
        assert.deepEqual([reader.name, writer.name], [read, act]);
        const answer = yield* reader.call({}, Option.some("read"));
        assert.deepEqual(answer, { text: "ok", isError: false });
        const invalid = yield* writer.call(null, Option.some("invalid"), "replayable");
        assert.isTrue(invalid.isError);
        const failures = yield* (yield* EffectApplications).failures;
        assert.deepEqual(failures, []);
        const action = yield* writer.call({ project: "api" }, Option.some("same"), "replayable");
        assert.isFalse(action.isError);
        assert.include(action.text, "truncated");
        assert.isAtMost(new TextEncoder().encode(action.text).length, 24000);
        const duplicate = yield* writer.call({ project: "api" }, Option.some("same"), "replayable");
        assert.deepEqual(duplicate, action);
        const replay = yield* writer.call(null, Option.some("same"), "replayable");
        assert.deepEqual(replay, action);
        assert.equal(actions, 1);
        yield* writer.call({ project: "web" }, Option.some("interrupted"));
        const environmentText = yield* encode(child.request.environment);
        assert.notInclude(environmentText, secret);
        assert.notInclude(environmentText, sentryToken);
        const files = yield* fs.readDirectory(child.request.cwd, { recursive: true });
        for (const file of files) {
          const path = child.request.cwd + "/" + file;
          if ((yield* fs.stat(path)).type === "File") {
            const contents = yield* fs.readFileString(path);
            assert.notInclude(contents, secret);
            assert.notInclude(contents, sentryToken);
          }
        }
        const [attempt] = (yield* runs.inspect(accepted.runId)).attempts;
        assert(attempt !== undefined);
        return { runId: accepted.runId, action, attemptId: attempt.id };
      }).pipe(Effect.scoped, Effect.provide(runtimeFor(loop)));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const key = `tool:${attemptId}:interrupted`;
        yield* sql`UPDATE usine_effect_applications SET state='applying', result_json=NULL, ended_at=NULL WHERE application_key=${key}`;
      }).pipe(Effect.provide(database));

      const edited = LoopFile.make({ ...loop, tools: [read], toolBudget: 200 });
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        const runs = yield* RunEngine;
        const child = yield* (yield* StubChildren).next.pipe(Effect.timeout("15 seconds"));
        const [reader, writer] = child.request.hostTools?.tools ?? [];
        assert(reader !== undefined && writer?.recover !== undefined);
        assert.deepEqual([reader.name, writer.name], [read, act]);
        const recovered = yield* writer.recover("same");
        assert.deepEqual(recovered, action);
        const interrupted = yield* writer.recover("interrupted");
        assert.deepEqual(interrupted, { isError: true, text: INTERRUPTED_TOOL_ACTION });
        const past = yield* reader.call({}, Option.some("more"));
        assert.include(past.text, "budget of 7");
        const replay = yield* writer.call({ project: "api" }, Option.some("same"), "replayable");
        assert.deepEqual(replay, action);
        assert.equal(actions, 2);
        yield* child.reply("Finished after restart");
        const snapshot = yield* waitFor(runs, runId, "Succeeded");
        const [attempt] = snapshot.attempts;
        assert(attempt !== undefined);
        assert.equal(attempt.id, attemptId);
        const transcript = yield* runs.transcript(
          TranscriptAllQuery.make({ attemptId: attempt.id }),
        );
        const transcriptText = yield* encode(transcript);
        assert.notInclude(transcriptText, secret);
        assert.notInclude(transcriptText, sentryToken);
        const rows = yield* (yield* EffectApplications).history([attempt.id]);
        assert.deepEqual(
          rows.map(({ state }) => state),
          ["applied", "failed"],
        );
        const view = yield* (yield* RunGitHubChanges).read([], runId);
        const change = view.attempts[0]?.changes.find(
          (entry) => entry._tag === "ToolAction" && entry.state === "applied",
        );
        assert(change?._tag === "ToolAction");
        assert.equal(change.tool, act);
        assert.equal(change.state, "applied");
        assert.deepEqual(change.args, { project: "api" });
      }).pipe(Effect.scoped, Effect.provide(runtimeFor(edited)));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  LIVE_TEST_TIMEOUT,
);
