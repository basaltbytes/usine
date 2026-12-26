// @module-tag timing
import { NodeCrypto, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { ReleaseVersion, UpgradeRecord } from "@usine/core/upgrade";
import { WorkerName } from "@usine/core/worker";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { savedSettings, TriggerCondition, TriggerRecheck } from "@usine/engine/trigger-condition";
import { Executor, fullPreflight } from "@usine/executor";
import { GitHubIdentity } from "@usine/github/identity";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { Operator } from "@usine/orchestrator/operator";
import { stepExecutorLayer } from "@usine/orchestrator/scheduler";
import { Context, Effect, Fiber, FileSystem, Layer, Option, Ref, Schema, Stream } from "effect";
import { HttpClient } from "effect/http";
import {
  committedBeforeCrash,
  polling,
  submission,
} from "../../../../packages/engine/test/support.ts";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { serverLayer } from "../../src/http.ts";
import { startupListener } from "../../src/listener.ts";
import { heldRuntime } from "../../src/upgrade/hold.ts";
import { authFixture } from "../auth/fixture.ts";
import { apiCatalogs, celWithSources } from "../streams.ts";
import { testViewer } from "../support/viewer.ts";

const worker = WorkerName.make("local");
const previous = ReleaseVersion.make("1.0.0");
const target = ReleaseVersion.make("2.0.0");

it.live(
  "answers as ready and checks its workers, but touches no attempt, until accepted",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const folder = yield* fileSystem.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
      });
      const directory = InstanceDirectory.make(folder);
      const pending = submission({ number: 1 });
      const runId = RunId.make("open-before-the-upgrade");
      yield* committedBeforeCrash(directory, (store) =>
        Effect.gen(function* () {
          yield* store.recordAndClaim(pending, runId);
          yield* store.beginAttempt(runId, worker, "local", Option.none());
        }),
      );

      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const called = (name: string) => Ref.update(calls, (before) => [...before, name]);
      const executor = Layer.mock(Executor)({
        kind: "local",
        preflight: () => called("preflight").pipe(Effect.as(fullPreflight)),
        isLive: () => called("isLive").pipe(Effect.as(true)),
        prepare: () => called("prepare").pipe(Effect.andThen(Effect.never)),
        recover: () => called("recover").pipe(Effect.as("found" as const)),
        sweep: called("sweep"),
      });
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        workers: [{ name: worker, kind: "local" }],
      });
      const loaded = LoadedInstance.make({
        config,
        agents: [],
        loops: [],
        invalidAgents: [],
        quarantinedLoops: [],
        warnings: [],
      });
      const current = Layer.mock(CurrentInstance)({
        get: Effect.succeed(loaded),
        changes: Stream.make(loaded),
        registerWorkers: () => Effect.void,
      });
      const scheduler = stepExecutorLayer(config, [pending.agent.brain]).pipe(
        Layer.provide(celWithSources),
        Layer.provide(
          Layer.mergeAll(executor, current, Layer.mock(GitHubIdentity)({ kind: "app" })),
        ),
      );
      const runtime = engineLayer(directory).pipe(
        Layer.provide(apiCatalogs),
        Layer.provide(scheduler),
        Layer.provide(
          Layer.succeed(TriggerCondition)({
            recheck: (value) =>
              Effect.succeed(TriggerRecheck.Matches({ settings: savedSettings(value) })),
          }),
        ),
        Layer.provide(LoopEffects.none),
      );

      const outcome = yield* Ref.make(
        UpgradeRecord.make({ previous, target, status: "installing" }),
      );
      const listener = yield* startupListener(target);
      yield* listener.started;
      const held = yield* heldRuntime(
        target,
        Option.some({
          outcome: Ref.get(outcome).pipe(Effect.asSome),
          unaccepted: Effect.succeedSome(target),
          recover: Effect.void,
        }),
        runtime,
      );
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
      const client = yield* HttpClient.HttpClient;
      const readiness = yield* client.get("/api/ready");
      assert.strictEqual(readiness.status, 200, "the helper can accept the server");
      const triggers = yield* Effect.forkScoped(held.released, { startImmediately: true });
      const turns = yield* Effect.forkScoped(held.turns.released, { startImmediately: true });
      yield* Effect.sleep("1500 millis");
      const beforeAcceptance = yield* Ref.get(calls);
      assert.deepStrictEqual(beforeAcceptance, ["preflight"]);
      assert.isUndefined(triggers.pollUnsafe(), "no trigger runs");
      assert.isUndefined(turns.pollUnsafe(), "no supervisor turn starts");
      const engine = Context.get(held.context, RunEngine);
      const untouched = yield* engine.inspect(runId);
      assert.strictEqual(untouched.attempts.length, 1);
      assert.isTrue(untouched.attempts.every(({ outcome }) => Option.isNone(outcome)));

      yield* Ref.set(outcome, UpgradeRecord.make({ previous, target, status: "good" }));
      yield* Fiber.join(triggers);
      yield* Fiber.join(turns);
      // The engine reaches the attempt that the earlier version left.
      const afterAcceptance = yield* Ref.get(calls).pipe(
        Effect.repeat({ schedule: polling, until: (seen) => seen.includes("isLive") }),
      );
      assert.include(afterAcceptance, "isLive");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        NodeHttpServer.layerTest.pipe(
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  { timeout: 30_000 },
);
