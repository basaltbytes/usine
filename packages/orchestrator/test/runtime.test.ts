import { jsonKey } from "@usine/core/json-key";
// This synchronous Node crypto boundary requires native key operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { generateKeyPairSync } from "node:crypto";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { BillingPools } from "@usine/core/agent/pool";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { ConfigurationStore } from "@usine/config/configuration";
import { memoryConfigurationLayer } from "@usine/config/memory";
import { ConfigParser } from "@usine/config/parser";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { AppCredentials, AppId, GitHubApp, PrivateKey } from "@usine/github/github-app";
import { GitHubAccessInspector } from "@usine/github/diagnosis";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { StepOutputName } from "@usine/core/step/output";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { LoopLabelWriter } from "@usine/engine/loop-labels";
import { StepExecutor } from "@usine/engine/step-executor";
import {
  Cause,
  Config,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Stream,
} from "effect";
import { EnvHttpProxyAgent, type Dispatcher, getGlobalDispatcher } from "undici";
import { expectTypeOf, vi } from "vitest";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { OutputRetention } from "../src/output-retention.ts";
import { OperatorObservation } from "../src/operator/operator.ts";
import {
  appRuntimeGitHub,
  gitHubAppLayer,
  operatorObservationLayer,
  runtimeLayer,
} from "../src/runtime.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { submission, waitFor } from "./local-worker/support.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { alwaysHoldsLayer } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { instance as fixtureInstance, walkthrough } from "./support/task.ts";

const STOP = "the runtime stops at its first read of the instance";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials = AppCredentials.make({
  appId: AppId.make(4242),
  privateKey: Redacted.make(
    PrivateKey.make(privateKey.export({ type: "pkcs1", format: "pem" }).toString()),
  ),
});

it.live("installs the HTTP dispatcher before it reads the instance for the parent's models", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-runtime-" });
    const agentDirectory = path.join(directory, "pi");
    yield* fileSystem.makeDirectory(agentDirectory);
    yield* fileSystem.writeFileString(
      path.join(agentDirectory, "settings.json"),
      jsonKey({ httpProxy: "http://127.0.0.1:9" }),
    );
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDirectory);
    vi.stubEnv("HTTP_PROXY", undefined);
    vi.stubEnv("HTTPS_PROXY", undefined);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    const initialDispatcher = getGlobalDispatcher();
    // The parent's models need the instance snapshot, so they never load here.
    const dispatchersAtRead: Array<Dispatcher> = [];
    const instance = CurrentInstance.of({
      get: Effect.suspend(() => {
        dispatchersAtRead.push(getGlobalDispatcher());
        return Effect.die(STOP);
      }),
      changes: Stream.die(STOP),
      reload: Effect.die(STOP),
      writes: Effect.die(STOP),
      commit: () => Effect.die(STOP),
      registerWorkers: () => Effect.die(STOP),
    });

    const built = yield* Layer.build(gitHubAppLayer(credentials));
    const exit = yield* Layer.build(
      runtimeLayer(
        InstanceDirectory.make(directory),
        InstanceId.make("6f0d2a8e-3b9c-4f1e-9a7d-2c5b8e1f4a3d"),
        appRuntimeGitHub({
          app: Context.get(built, GitHubApp),
          id: credentials.appId,
          inspector: Context.get(built, GitHubAccessInspector),
        }),
      ).pipe(
        Layer.provide(Layer.succeed(CurrentInstance, instance)),
        Layer.provide(Layer.succeed(BillingPools)([])),
        Layer.provide(
          Layer.succeed(ConfigurationStore)({
            read: Effect.die(STOP),
            list: () => Effect.die(STOP),
            revision: () => Effect.die(STOP),
            commit: () => Effect.die(STOP),
            changes: () => Stream.die(STOP),
          }),
        ),
      ),
    ).pipe(Effect.scoped, Effect.exit);

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) assert.deepStrictEqual(Cause.squash(exit.cause), STOP);
    assert.isAbove(dispatchersAtRead.length, 0);
    const dispatcher = getGlobalDispatcher();
    assert.notStrictEqual(dispatcher, initialDispatcher);
    assert.instanceOf(dispatcher, EnvHttpProxyAgent);
    for (const atRead of dispatchersAtRead) assert.strictEqual(atRead, dispatcher);
    // Pi's global `httpProxy` setting is the proxy default.
    const httpsProxy = yield* Config.String("HTTPS_PROXY");
    assert.strictEqual(httpsProxy, "http://127.0.0.1:9");
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it("includes the output retention job in the runtime", () => {
  expectTypeOf<OutputRetention>().toExtend<Layer.Success<ReturnType<typeof runtimeLayer>>>();
});

// Every Attempt stores a walkthrough written at commit aaa….
const walkthroughExecutor = Layer.succeed(StepExecutor)({
  workers: Effect.succeed([WorkerName.make("local")]),
  isLive: () => Effect.succeed(false),
  outcome: () => Effect.succeedNone,
  recover: () => Effect.succeed("found" as const),
  intervene: () => Effect.void,
  interrupt: () => Effect.void,
  occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
  sweep: Effect.void,
  discard: () => Effect.void,
  reserve: () =>
    Effect.succeed({ worker: WorkerName.make("local"), kind: "local", release: Effect.void }),
  execute: () =>
    Effect.succeed(
      StepCompletion.fromResult(StepResult.make({ message: "Walked through", facts: [] }), [
        walkthrough("a", "Review"),
      ]),
    ),
});

it.live("keeps a member's walkthrough review marks in the runtime database across restarts", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const temporary = yield* fileSystem.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-runtime-review-",
    });
    const directory = InstanceDirectory.make(temporary);
    const runId = yield* Effect.gen(function* () {
      const engine = yield* RunEngine;
      const submitted = yield* engine.submit(submission(1));
      if (submitted._tag !== "Claimed") return yield* Effect.die("the Run was not claimed");
      yield* waitFor(engine, submitted.runId, "Succeeded");
      return submitted.runId;
    }).pipe(
      Effect.provide(
        engineLayer(directory).pipe(
          Layer.provide(catalogPools),
          Layer.provide(walkthroughExecutor),
          Layer.provide(alwaysHoldsLayer),
          Layer.provide(LoopLabelWriter.none),
        ),
      ),
    );
    const loaded = yield* fixtureInstance;
    const name = StepOutputName.make("walkthrough");
    const marks = {
      version: 1 as const,
      walkthrough: "walkthroughs/review.md",
      pr: 41,
      stamp: "a".repeat(40),
      sections: { intro: { hash: "hash-intro", at: "2026-12-06T10:00:00.000Z" } },
      files: {},
    };
    // Each use builds the setup-mode composition again on the same directory, as a restart does.
    const asAda = <A, E>(use: (operator: OperatorObservation["Service"]) => Effect.Effect<A, E>) =>
      Effect.flatMap(OperatorObservation, use).pipe(
        Effect.provideService(ActingMember, Option.some(OperatorLogin.make("ada"))),
        Effect.provide(
          operatorObservationLayer(directory).pipe(
            Layer.provide(fixedInstanceLayer(loaded)),
            Layer.provide(catalogPools),
            Layer.provide(memoryConfigurationLayer),
            Layer.provide(ConfigParser.layer.pipe(Layer.provide(MarcbachmannCelLayer))),
          ),
        ),
      );
    yield* asAda((operator) => operator.saveWalkthroughReview(runId, name, marks));
    const read = yield* asAda((operator) => operator.walkthroughReview(runId, name));
    assert.deepStrictEqual(read, Option.some(marks));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
