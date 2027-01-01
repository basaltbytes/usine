import { testViewer } from "../support/viewer.ts";
import { jsonKey } from "@usine/core/json-key";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { NodeServices } from "@effect/platform-node";
import { localSqliteLayer } from "@usine/engine/local-sqlite";

import { GitHubPolling } from "@usine/github/polling";

import {
  ConfigurationStore,
  ConfigurationStoreError,
  ConfigurationRevisionNumber,
  configurationDiff,
  configurationEntities,
} from "@usine/config/configuration";
import { memoryConfigurationLayer } from "@usine/config/memory";
import { sqliteConfigurationLayer } from "@usine/config/sqlite";
import { ConfigParser } from "@usine/config/parser";
import { LoadedInstance } from "@usine/config/instance";
import { InstancePath } from "@usine/config/file";
import { InstanceDirectory } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
import { WriterAccount, BotLogin, WriterAccountId } from "@usine/core/worker";
import { LoopControl, LoopRuntimeState } from "@usine/engine/loop-control";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { Executor, fullPreflight, WorkerCapabilityError } from "@usine/executor";
import { AppSlug } from "@usine/github/github-app";
import { AppWriter, GitHubIdentity } from "@usine/github/identity";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { ConfigurationEditor, Operator, OperatorConfiguration } from "@usine/orchestrator/operator";
import { idleTriggersLayer } from "@usine/orchestrator/idle-triggers";
import { stepExecutorLayer } from "@usine/orchestrator/scheduler";
import { WorkerStatus } from "@usine/orchestrator/worker-status";
import type { BillingPools } from "@usine/core/agent/pool";
import type { StreamCatalog } from "@usine/config/stream";
import { Context, Effect, FileSystem, Layer, Option, Ref, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { SqlClient } from "effect/sql";
import { apiRoutes } from "../../src/http.ts";
import { configurationLoopControlLayer } from "../../src/configuration/store.ts";
import { apiCatalogs, celWithSources, celWithStreams } from "../streams.ts";

const parserLayer = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
export const unused = Effect.die("unused test service operation");
export const agentText =
  "---\nharness: codex\nmodel: gpt-6.1-sol\noptions:\n  effort: high\n---\nImplement.\n";
export const loopText =
  "---\ntrigger: { on: github.issue, if: 'true' }\nagent: developer\n---\nImplement.\n";

/** Reads the loop of the configuration that `harness` imports: its key and its stored value. */
export const importedLoop = Effect.fn("test.importedLoop")(function* (
  store: ConfigurationStore["Service"],
) {
  const { instance } = yield* store.read;
  const entities = Option.match(instance, { onNone: () => [], onSome: configurationEntities });
  const loop = entities.find(({ key }) => key.kind === "loop");
  if (loop === undefined) return yield* Effect.die("missing imported loop");
  const value = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(loop.value);
  return { key: loop.key, value };
});

/**
 * Builds the configuration API over a configuration store: `memory`, or `sqlite` in the runtime
 * database, which `sql` reaches. `catalogs` holds the billing pools and the streams that the API
 * serves; the loops themselves parse against the bundled streams.
 */
export const harness = (
  catalog: Layer.Layer<GitHubIdentity | GitHubPolling> | Layer.Layer<never> = Layer.empty,
  catalogs: Layer.Layer<BillingPools | StreamCatalog> = apiCatalogs,
  storage: "memory" | "sqlite" = "memory",
) =>
  Effect.gen(function* () {
    const states = yield* Ref.make(new Map<LoopName, LoopRuntimeState>());
    const setPause = (loop: LoopName, paused: boolean) =>
      Ref.modify(states, (previous) => {
        const state = LoopRuntimeState.make({ loop, paused });
        return [state, new Map(previous).set(loop, state)];
      });
    const controls = LoopControl.of({
      awaitUnpaused: () => Effect.die("unused"),
      isPaused: (loop) => Ref.get(states).pipe(Effect.map((all) => all.get(loop)?.paused ?? false)),
      states: Ref.get(states).pipe(Effect.map((all) => [...all.values()])),
      pause: (loop) => setPause(loop, true),
      unpause: (loop) => setPause(loop, false),
    });
    const controlLayer = Layer.succeed(LoopControl, controls);
    const directory = yield* FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        fs.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-configuration-http-",
        }),
      ),
      Effect.map(InstanceDirectory.make),
      Effect.provide(NodeServices.layer),
    );
    const database = yield* Layer.build(
      localSqliteLayer(directory).pipe(Layer.provide(NodeServices.layer)),
    );
    const storeLayer = configurationLoopControlLayer.pipe(
      Layer.provide(storage === "sqlite" ? sqliteConfigurationLayer : memoryConfigurationLayer),
      Layer.provide(controlLayer),
      Layer.provideMerge(parserLayer),
      Layer.provide(Layer.succeedContext(database)),
      Layer.provide(NodeServices.layer),
    );
    const base = yield* Layer.build(storeLayer);
    const parser = Context.get(base, ConfigParser);
    const underlyingStore = Context.get(base, ConfigurationStore);
    const failNextCommit = yield* Ref.make(Option.none<ConfigurationStoreError>());
    const store = ConfigurationStore.of({
      ...underlyingStore,
      commit: (request) =>
        Ref.getAndSet(failNextCommit, Option.none()).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => underlyingStore.commit(request),
              onSome: Effect.fail,
            }),
          ),
        ),
    });
    const services = Context.add(base, ConfigurationStore, store);

    const decodedValue2 = yield* parser.parseAgentFile(
      InstancePath.make("agents/developer.md"),
      agentText,
    );

    const initial = LoadedInstance.make({
      config: yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        "version: 2\noperator: operator\nprojects: [{ id: acme-project, name: Project, repositories: [acme/project] }, { id: acme-other, name: Other, repositories: [acme/other] }]\nrepos:\n  - name: acme/project\n    tags: [app]\n  - name: acme/other\n    tags: [other]\n",
      ),
      agents: [decodedValue2],
      loops: [
        yield* parser.parseLoopFile(
          InstancePath.make("projects/acme-project/loops/implement.md"),
          loopText,
        ),
      ],
      invalidAgents: [],
      quarantinedLoops: [],
      warnings: [],
    });
    const decodedValue4 = configurationEntities(initial);
    const first = yield* store.commit({
      expected: ConfigurationRevisionNumber.make(0),
      actor: initial.config.operator,
      message: Option.some("Initial import"),
      changes: configurationDiff([], decodedValue4),
    });
    const currentContext = yield* Layer.build(
      CurrentInstance.layer(InstanceDirectory.make("/instance"), initial, first.number).pipe(
        Layer.provide(Layer.succeedContext(services)),
      ),
    );
    const current = Context.get(currentContext, CurrentInstance);
    const preflightAction = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const workers = new Map(initial.config.workers.map((worker) => [worker.name, worker]));
    const currentLayer = Layer.succeed(CurrentInstance, current);
    const scheduler = yield* Layer.build(
      stepExecutorLayer(
        initial.config,
        initial.agents.map(({ agent }) => agent.brain),
        {
          workers: {
            add: (worker) =>
              Effect.sync(() => {
                workers.set(worker.name, worker);
              }),
            remove: (worker) =>
              Effect.sync(() => {
                workers.delete(worker);
              }),
          },
        },
      ).pipe(
        Layer.provide(celWithSources),
        Layer.provide(currentLayer),
        Layer.provide(
          Layer.succeed(Executor, {
            kind: "local",
            recover: () => unused,
            isLive: () => unused,
            outcome: () => unused,
            prepare: () => unused,
            maxReattachMinutes: () => unused,
            cancel: () => unused,
            intervene: () => unused,
            sweep: Effect.void,
            preflight: (worker) =>
              Ref.getAndSet(preflightAction, Effect.void).pipe(
                Effect.flatten,
                Effect.andThen(
                  worker === "broken"
                    ? Effect.fail(
                        WorkerCapabilityError.make({
                          worker,
                          capability: "memory",
                          message: "Insufficient memory",
                          cause: "private observation",
                        }),
                      )
                    : Effect.succeed(fullPreflight),
                ),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(GitHubIdentity)({
            kind: "app",
            writer: Effect.succeed(
              AppWriter.make({
                slug: AppSlug.make("test"),
                account: WriterAccount.make({
                  login: BotLogin.make("test[bot]"),
                  id: WriterAccountId.make(1),
                }),
              }),
            ),
          }),
        ),
      ),
    );
    yield* Context.get(scheduler, WorkerStatus).startupFailures;
    const editorContext = yield* Layer.build(
      ConfigurationEditor.layer.pipe(
        Layer.provide(celWithStreams),
        Layer.provide(
          Layer.succeed(ItemProjectionReader, {
            get: () => unused,
            target: (id) => Effect.succeed({ kind: "item", id }),
            unsettled: () => unused,
            list: () => Effect.succeed([]),
          }),
        ),
        Layer.provide(currentLayer),
        Layer.provide(Layer.succeedContext(services)),
      ),
    );
    const viewContext = yield* Layer.build(
      OperatorConfiguration.layer.pipe(
        Layer.provide(controlLayer),
        Layer.provide(idleTriggersLayer),
        Layer.provide(Layer.succeedContext(scheduler)),
        Layer.provide(
          Layer.succeed(RepositoryLabelProjectionReader, {
            get: () => Effect.succeedNone,
          }),
        ),
      ),
    );
    const views = Context.get(viewContext, OperatorConfiguration);
    const operator = Layer.mock(Operator)({
      viewer: testViewer(current.get),
      configuration: current.get.pipe(Effect.flatMap(views.view)),
    });
    const app = HttpRouter.toWebHandler(
      apiRoutes.pipe(
        Layer.provide(catalogs),
        HttpRouter.provideRequest(
          Layer.mergeAll(operator, Layer.succeedContext(editorContext), catalog),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const request = (method: string, path: string, body?: Schema.Json) =>
      Effect.gen(function* () {
        // These tests read the configuration as the configuration editor does: from its view.
        const options: RequestInit = { method };
        if (body !== undefined) options.body = jsonKey(body);
        const base = path === "" ? "/api/views/configuration" : "/api/configuration";
        const response = yield* Effect.promise(() =>
          app.handler(new Request(`http://localhost${base}${path}`, options)),
        );
        const value: unknown = yield* Effect.promise(() => response.json());
        return { status: response.status, body: value };
      });
    return {
      request,
      handler: app.handler,
      editor: Context.get(editorContext, ConfigurationEditor),
      store,
      sql: Context.get(database, SqlClient.SqlClient),
      current,
      controls,
      preflightAction,
      failNextCommit,
      workers,
      status: Context.get(scheduler, WorkerStatus),
    };
  });
