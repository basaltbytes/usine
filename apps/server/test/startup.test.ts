// @module-tag timing
import { testViewer } from "./support/viewer.ts";
import { LoopEffects } from "@usine/engine/effects";
import { NodeCrypto, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { EventId, DedupKey } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer, localSqliteLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { savedSettings, TriggerCondition, TriggerRecheck } from "@usine/engine/trigger-condition";
import { Executor, ExecutorError } from "@usine/executor";
import { InfraFailure } from "@usine/core/attempt/failure";
import {
  Array as EffectArray,
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Result,
  Schedule,
  Schema,
  Scope,
} from "effect";
import { HttpClient } from "effect/http";
import { serverLayer } from "../src/http.ts";
import { Operator } from "@usine/orchestrator/operator";
import { authFixture } from "./auth/fixture.ts";
import { assert, it } from "@effect/vitest";
import { committedBeforeCrash, submission } from "../../../packages/engine/test/support.ts";
import {
  ADDRESS,
  WORKER,
  executorLayer,
  fakeMachine,
  mintingProvider,
  noGateway,
  COMMIT_AUTHOR,
} from "../../../packages/executor/test/ssh/support.ts";
import { copyHistory } from "./operator-reads/history.ts";
import { startupListener } from "../src/listener.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { apiCatalogs } from "./streams.ts";

it.live(
  "answers the version while recovering 400 finished attempts without per-attempt remote commands",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const value = submission({ number: 1 });
      const template = RunId.make("finished");
      yield* committedBeforeCrash(directory, (store) =>
        Effect.gen(function* () {
          yield* store.recordAndClaim(value, template);
          const started = yield* store.beginAttempt(template, WORKER, "local", Option.none());
          assert(started._tag === "AttemptStarted");
          yield* store.finishAttempt(
            started.execution.attempt,
            Result.succeed(StepResult.make({ message: "done", facts: [] })),
            "UnlessUnmatched",
            {
              picked: Option.none(),
              greenLabels: {
                inherited: [],
                inheritedMissing: Option.none(),
                loop: Option.none(),
              },
            },
          );
        }),
      );
      yield* copyHistory(
        [],
        EffectArray.makeBy(399, (index) => ({
          template,
          itemKey: value.itemKey,
          eventId: EventId.make(`event-copy-${index}`),
          dedupKey: DedupKey.make(`event-copy-${index}`),
        })),
      ).pipe(Effect.provide(localSqliteLayer(directory)));
      const machine = fakeMachine();
      const connectionWrites: Array<string> = [];
      const executor = executorLayer(machine, mintingProvider(), ADDRESS, undefined, undefined, {
        attemptConnections: {
          read: () => Effect.succeedNone,
          write: (id) => Effect.sync(() => void connectionWrites.push(id)),
          remove: () => Effect.void,
        },
      }).pipe(Layer.provide(noGateway));
      const recovering = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let recovered = 0;
      let firstCommands = 0;
      const scheduler = Layer.effect(
        StepExecutor,
        Effect.gen(function* () {
          const remote = yield* Executor;
          return StepExecutor.of({
            workers: Effect.succeed([WORKER]),
            isLive: remote.isLive,
            outcome: remote.outcome,
            recover: (attempt, sink) =>
              Effect.gen(function* () {
                const leftovers = yield* remote
                  .recover(attempt, sink, Effect.succeed(COMMIT_AUTHOR))
                  .pipe(
                    Effect.catchIf(Schema.is(ExecutorError), (error) =>
                      InfraFailure.make({ message: error.message, cause: error }),
                    ),
                  );
                recovered += 1;
                if (recovered === 1) {
                  firstCommands = machine.state.calls.length;
                  yield* Deferred.succeed(recovering, undefined);
                  yield* Deferred.await(finish);
                }
                return leftovers;
              }),
            occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
            reserve: () => Effect.die("finished runs start no attempt"),
            execute: () => Effect.die("finished runs start no attempt"),
            intervene: () => Effect.die("unused"),
            interrupt: () => Effect.void,
            sweep: Effect.void,
            discard: () => Effect.void,
          });
        }),
      ).pipe(Layer.provide(executor));
      const runtime = engineLayer(directory).pipe(
        Layer.provide(apiCatalogs),
        Layer.provide(scheduler),
        Layer.provide(
          Layer.succeed(TriggerCondition)({
            recheck: (submission) =>
              Effect.succeed(TriggerRecheck.Matches({ settings: savedSettings(submission) })),
          }),
        ),
        Layer.provide(LoopEffects.none),
      );
      const listener = yield* startupListener("0.5.1-next.341");
      const client = yield* HttpClient.HttpClient;
      const beforeStart = yield* client.get("/api/version");
      assert.strictEqual(beforeStart.status, 503);
      assert.strictEqual(beforeStart.headers["retry-after"], "1");
      assert.strictEqual(beforeStart.headers["connection"], "close");
      yield* listener.started;
      const context = yield* Layer.build(runtime);
      assert(Context.get(context, RunEngine));
      yield* Deferred.await(recovering);
      const version = yield* client.get("/api/version");
      assert.strictEqual(version.status, 200);
      const currentJson = yield* version.json;
      assert.strictEqual(currentJson, "0.5.1-next.341");
      assert.strictEqual(recovered, 1, "the API answers before reconciliation finishes");
      const notReady = yield* client.get("/api/ready");
      assert.strictEqual(notReady.status, 503);
      assert.strictEqual(notReady.headers["retry-after"], "1");
      const waiting = yield* client.post("/api/runs");
      assert.strictEqual(waiting.status, 503);
      yield* Deferred.succeed(finish, undefined);
      yield* Effect.repeat(
        Effect.sync(() => recovered),
        { until: (count) => count === 400, schedule: Schedule.spaced("10 millis") },
      ).pipe(Effect.timeout("20 seconds"));
      assert.strictEqual(
        machine.state.calls.length,
        firstCommands,
        "finished attempts add no remote command",
      );
      assert.deepStrictEqual(connectionWrites, []);
      const auth = yield* authFixture();
      yield* Layer.build(
        serverLayer(
          Layer.mock(Operator)({ viewer: testViewer() }),
          directory,
          listener,
          auth,
          Layer.empty,
          Layer.empty,
        ).pipe(Layer.provide(apiCatalogs)),
      );
      const readiness = yield* client.get("/api/ready");
      assert.strictEqual(readiness.status, 200);
      const nextJson = yield* readiness.json;
      assert.deepStrictEqual(nextJson, { ok: true });
      const ready = yield* client.get("/api/overview");
      assert.strictEqual(
        ready.status,
        401,
        "runtime routes replace startup responses on the same listener",
      );
      assert.strictEqual(ready.headers["x-frame-options"], "DENY");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        NodeHttpServer.layerTest.pipe(
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  // Took at most 6.5 seconds on a 4-core machine with 12 busy processes, and 2 seconds when idle.
  30_000,
);

it.live("restores the startup responses when the installed routes close", () =>
  Effect.gen(function* () {
    const listener = yield* startupListener("0.5.1-next.341");
    const auth = yield* authFixture();
    const client = yield* HttpClient.HttpClient;
    const routes = yield* Scope.make();
    yield* Layer.buildWithScope(
      serverLayer(
        Layer.mock(Operator)({ viewer: testViewer() }),
        "",
        listener,
        auth,
        Layer.empty,
        Layer.empty,
      ).pipe(Layer.provide(apiCatalogs)),
      routes,
    );
    const unstarted = yield* client.get("/api/overview");
    assert.strictEqual(unstarted.status, 503, "routes wait until startup has finished");
    yield* listener.started;
    const installed = yield* client.get("/api/overview");
    assert.strictEqual(installed.status, 401);
    yield* Scope.close(routes, Exit.void);
    const restored = yield* client.get("/api/overview");
    assert.strictEqual(restored.status, 503);
    assert.strictEqual(restored.headers["retry-after"], "1");
    const version = yield* client.get("/api/version");
    assert.strictEqual(version.status, 200);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      NodeHttpServer.layerTest.pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
