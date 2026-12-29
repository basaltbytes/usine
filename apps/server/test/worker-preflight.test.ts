import { GitHubIssueWriter } from "@usine/github/issue-writer";
// @module-tag timing
import { PluginName } from "@usine/core/plugin";
import { LoopEffects } from "@usine/engine/effects";
import { GitHubMerges } from "@usine/github/merge";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { GitHubItemHistory } from "@usine/github/item-history";
import { WorkerStatus } from "@usine/orchestrator/worker-status";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import {
  Configuration,
  ConfigurationRevisionNumber,
  ConfigurationStore,
} from "@usine/config/configuration";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { WriterAccount, BotLogin, WriterAccountId, WorkerName } from "@usine/core/worker";
import { RunEngine, Submission } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { savedSettings, TriggerCondition, TriggerRecheck } from "@usine/engine/trigger-condition";
import { Executor, ExecutorOperationError, fullPreflight } from "@usine/executor";
import { AppSlug } from "@usine/github/github-app";
import { AppWriter, GitHubIdentity } from "@usine/github/identity";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { idleTriggersLayer } from "@usine/orchestrator/idle-triggers";
import { Operator, OperatorObservation } from "@usine/orchestrator/operator";
import { DeskView } from "@usine/api/desk";
import { FactoryOverview } from "@usine/api/overview";
import { WorkerPreflightView, ConfigurationView } from "@usine/api/configuration";
import { stepExecutorLayer } from "@usine/orchestrator/scheduler";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpRouter } from "effect/http";
import { TestClock } from "effect/testing";
import { assert, it } from "@effect/vitest";
import { memoryWalkthroughReviewStoreLayer } from "@usine/orchestrator/walkthrough-review/memory";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs, celWithSources, celWithStreams } from "./streams.ts";

const failedWorker = WorkerName.make("failed");
const healthyWorker = WorkerName.make("healthy");
const instance = Effect.gen(function* () {
  const decodedValue1 = yield* Schema.decodeEffect(UsineConfig)({
    version: 1,
    repos: [],
    workers: [
      { name: failedWorker, kind: "local" },
      { name: healthyWorker, kind: "local" },
    ],
  });
  return LoadedInstance.make({
    config: decodedValue1,
    agents: [],
    loops: [],
    invalidAgents: [],
    quarantinedLoops: [],
    warnings: [],
  });
});
const submission = Submission.make({
  source: Option.some(PluginName.make("github")),
  event: Event.make({
    id: EventId.make("preflight-event"),
    dedupKey: DedupKey.make("preflight-event"),
    payload: {},
    receivedAt: DateTime.makeUnsafe("2026-10-28T00:00:00Z"),
  }),
  itemKey: ItemKey.make("basaltbytes/usine#657"),
  loop: LoopName.make("implement"),
  step: StepName.make("implement"),
  approval: "none",
  repository: RepositoryName.make("basaltbytes/usine"),
  revision: RepositoryRevision.make("main"),
  task: AttemptTask.make("Implement the issue"),
  agent: Agent.make({
    name: AgentName.make("developer"),
    brain: BrainSpec.make({
      harness: Harness.make("codex"),
      model: ModelId.make("gpt-6-sol"),
      effort: Effort.make("high"),
    }),
    persona: AgentPersona.make("Implement the issue"),
  }),
});

it.live(
  "runs on-demand preflight, refuses busy workers, stores failures, and restores scheduling and attention without restarting",
  () =>
    Effect.gen(function* () {
      const program = Effect.gen(function* () {
        const fixtureInstance = yield* instance;

        const currentDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-preflight-api-",
        });
        const directory = InstanceDirectory.make(currentDirectory);
        const executing = yield* Deferred.make<WorkerName>();
        let failedChecks = 0;
        let broken = true;
        let delayCheck = false;
        const checking = yield* Deferred.make<void>();
        const finishCheck = yield* Deferred.make<void>();
        const executor = Layer.mock(Executor)({
          kind: "local",
          preflight: (worker, brains) =>
            Effect.gen(function* () {
              assert.deepStrictEqual(brains, [submission.agent.brain]);
              if (worker === failedWorker) {
                failedChecks += 1;
                if (delayCheck) {
                  yield* Deferred.succeed(checking, undefined);
                  yield* Deferred.await(finishCheck);
                }
              }
              if (worker === failedWorker && broken)
                return yield* ExecutorOperationError.make({
                  operation: "preflight",
                  message:
                    "SSH destination is unreachable. Correct the worker destination or restore connectivity.",
                  cause: "offline",
                });
              return fullPreflight;
            }),
          prepare: (request) =>
            Deferred.succeed(executing, request.worker).pipe(Effect.andThen(Effect.never)),
          sweep: Effect.void,
        });
        const current = Layer.succeed(CurrentInstance)({
          get: Effect.succeed(fixtureInstance),
          changes: Stream.make(fixtureInstance),
          reload: Effect.die("unused"),
          commit: () => Effect.die("unused"),
          writes: Effect.succeed([]),
          registerWorkers: () => Effect.void,
        });
        const app = Layer.mock(GitHubIdentity)({
          kind: "app",
          writer: Effect.succeed(
            AppWriter.make({
              slug: AppSlug.make("usine-test"),
              account: WriterAccount.make({
                login: BotLogin.make("usine-test[bot]"),
                id: WriterAccountId.make(4242),
              }),
            }),
          ),
        });
        const scheduler = stepExecutorLayer(fixtureInstance.config, [submission.agent.brain]).pipe(
          Layer.provide(celWithSources),
          Layer.provide(Layer.mergeAll(executor, current, app)),
        );
        const engine = engineLayer(directory).pipe(
          Layer.provide(apiCatalogs),
          Layer.provideMerge(scheduler),
          Layer.provide(
            Layer.succeed(TriggerCondition)({
              recheck: (submission) =>
                Effect.succeed(TriggerRecheck.Matches({ settings: savedSettings(submission) })),
            }),
          ),
          Layer.provide(LoopEffects.none),
        );
        const observation = Layer.merge(OperatorObservation.layer, Operator.layer).pipe(
          Layer.provide(memoryWalkthroughReviewStoreLayer),
          Layer.provide(
            Layer.mergeAll(
              current,
              Layer.mock(ConfigurationStore)({
                read: Effect.succeed(
                  Configuration.make({
                    number: ConfigurationRevisionNumber.make(1),
                    instance: Option.some(fixtureInstance),
                  }),
                ),
              }),
              Layer.mock(GitHubIssueWriter)({}),
              Layer.mock(GitHubItemWriter)({}),
              Layer.mock(GitHubMerges)({}),
              Layer.mock(GitHubItemHistory)({}),
              app,
            ),
          ),
          Layer.provide(Layer.merge(idleTriggersLayer, celWithStreams)),
          Layer.provideMerge(engine),
          Layer.provide(apiCatalogs),
        );
        yield* Effect.gen(function* () {
          const runs = yield* RunEngine;
          const steps = yield* StepExecutor;
          const operator = yield* Operator;
          const status = yield* WorkerStatus;
          const server = HttpRouter.serve(
            apiRoutes.pipe(
              Layer.provide(apiCatalogs),
              HttpRouter.provideRequest(Layer.succeed(Operator, operator)),
            ),
            { disableLogger: true },
          ).pipe(Layer.provideMerge(NodeHttpServer.layerTest));
          yield* Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const overview = client.get("/api/overview").pipe(
              Effect.tap((response) => Effect.sync(() => assert.strictEqual(response.status, 200))),
              Effect.flatMap((response) => response.text),
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(FactoryOverview))),
            );
            yield* status.startupFailures;
            const before = yield* overview;
            assert.deepStrictEqual(
              before.needsYou.map((need) => need._tag),
              ["WorkerPreflightNeed"],
            );
            const need = before.needsYou[0];
            assert(need?._tag === "WorkerPreflightNeed");
            assert.strictEqual(need.worker, failedWorker);
            assert.include(need.message, "Correct the worker destination");
            yield* runs.submit(submission);
            const executingResult = yield* Deferred.await(executing);
            assert.strictEqual(executingResult, healthyWorker);
            const busy = yield* client.post(`/api/workers/${healthyWorker}/preflight`);
            assert.strictEqual(busy.status, 409);
            const currentText = yield* busy.text;
            assert.include(currentText, '"code":"usine.worker_preflight_rejected"');
            const missing = yield* client.post("/api/workers/missing/preflight");
            assert.strictEqual(missing.status, 409);
            const nextText = yield* missing.text;
            assert.include(nextText, "isn't configured");
            const failed = yield* client.post(`/api/workers/${failedWorker}/preflight`).pipe(
              Effect.tap((response) => Effect.sync(() => assert.strictEqual(response.status, 200))),
              Effect.flatMap((response) => response.text),
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.fromJsonString(WorkerPreflightView)),
              ),
            );
            assert.strictEqual(failed.prerequisites?._tag, "Failed");

            assert.deepStrictEqual(
              (yield* status.unavailable).map(({ worker }) => worker),
              [failedWorker],
            );
            broken = false;
            delayCheck = true;
            const requested = yield* client
              .post(`/api/workers/${failedWorker}/preflight`)
              .pipe(Effect.forkChild);
            yield* Deferred.await(checking);
            const duplicate = yield* client.post(`/api/workers/${failedWorker}/preflight`);
            assert.strictEqual(duplicate.status, 409);
            const updatedText = yield* duplicate.text;
            assert.include(updatedText, "already running");
            const during = yield* client.get("/api/views/configuration").pipe(
              Effect.flatMap((response) => response.text),
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ConfigurationView))),
            );
            assert.strictEqual(
              during.workers.find(({ name }) => name === failedWorker)?.preflightRunning,
              true,
            );
            const waiting = yield* steps
              .reserve(RunId.make("waiting-for-failed"), submission, Option.some(failedWorker))
              .pipe(Effect.forkChild);
            yield* Effect.yieldNow;
            assert.isUndefined(waiting.pollUnsafe());
            yield* Deferred.succeed(finishCheck, undefined);
            const response = yield* Fiber.join(requested);
            assert.strictEqual(response.status, 200);
            const latestText = yield* response.text;
            const fresh = yield* Schema.decodeEffect(Schema.fromJsonString(WorkerPreflightView))(
              latestText,
            );
            assert.strictEqual(fresh.prerequisites?._tag, "Passed");

            assert.strictEqual((yield* status.checking).size, 0);

            const stored = yield* operator.configuration;
            assert.deepStrictEqual(
              stored.workers.find(({ name }) => name === failedWorker)?.prerequisites,
              fresh.prerequisites,
            );
            const lease = yield* Fiber.join(waiting);
            assert.strictEqual(lease.worker, failedWorker);
            assert.strictEqual(failedChecks, 3);

            assert.deepStrictEqual((yield* overview).needsYou, []);
            const desk = yield* client.get("/api/desk").pipe(
              Effect.flatMap((response) => response.text),
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DeskView))),
            );
            assert.strictEqual(
              desk.workers.find(({ name }) => name === failedWorker)?.preflight?._tag,
              "Passed",
            );
            yield* lease.release;
            yield* TestClock.adjust("10 minutes");
            assert.strictEqual(failedChecks, 3, "a passing manual check cancels automatic retries");
          }).pipe(Effect.provide(server));
        }).pipe(Effect.provide(observation));
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeServices.layer.pipe(Layer.provideMerge(TestClock.layer()))),
      );
      yield* program;
    }),
  30_000,
);
