// @module-tag timing
// Fetch and agent SDK interfaces require Promise callbacks.
// @effect-diagnostics asyncFunction:off
import { LoopEffects } from "@usine/engine/effects";
import { memoryWalkthroughReviewStoreLayer } from "../src/walkthrough-review/memory.ts";
import { harnessesLive } from "@usine/agents/harness/node";
import { configurationLayer } from "./support/configuration.ts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { stubAttemptRuntime, StubStorage } from "@usine/durable/testing";
import { StepExecutor } from "@usine/engine/step-executor";
import { hostLoginLockLayer } from "@usine/executor";
import {
  ConfigProvider,
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { idleTriggersLayer } from "../src/idle-triggers.ts";
import { OperatorObservation } from "../src/operator/operator.ts";
import { workerEngineLayer } from "../src/worker-engine.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { credentialLayer, submission } from "./local-worker/support.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testAppLayer } from "./support/github-app.ts";
import { AppId } from "@usine/github/github-app";
import { alwaysHoldsLayer } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { celWithSources, schedulerTestLayer } from "./support/sources.ts";

// Nothing listens on port 1, so the SSH executor's preflight fails at once.
const unreachable = {
  name: "eu-one",
  kind: "ssh",
  destination: "usine@127.0.0.1",
  port: 1,
  root: "/srv/usine",
} as const;

// Nothing listens on port 1, so the Cloudflare executor's health check fails at once.
const unreachableCloudflare = {
  name: "cf-one",
  kind: "cloudflare",
  worker_url: "https://127.0.0.1:1",
  access_client_id_env: "PATH",
  access_client_secret_env: "PATH",
  image: "usine",
} as const;

const engineOf = (
  workers: NonNullable<(typeof UsineConfig.Encoded)["workers"]>,
  app: Option.Option<AppId> = Option.some(AppId.make(4242)),
) =>
  Effect.gen(function* () {
    const currentDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "usine-engine-",
    });
    const directory = InstanceDirectory.make(currentDirectory);
    const config = yield* Schema.decodeEffect(UsineConfig)({ version: 1, repos: [], workers });
    return yield* Layer.build(
      workerEngineLayer(
        directory,
        InstanceId.make("0b4e7f3c-5a2d-4c1e-9f6b-8d7a2e1c3b4f"),
        config,
        [],
        app,
      ).pipe(
        Layer.provide(catalogPools),
        Layer.provide(harnessesLive),
        Layer.provide(credentialLayer),
        Layer.provide(schedulerTestLayer),
        Layer.provide(stubAttemptRuntime(new StubStorage())),
        Layer.provide(hostLoginLockLayer),
        Layer.provide(alwaysHoldsLayer),
        Layer.provide(LoopEffects.none),
        Layer.provide(fixedConfigLayer(config)),
        Layer.provide(testAppLayer),
      ),
    );
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));

const startupFailure = (...args: Parameters<typeof engineOf>) =>
  engineOf(...args).pipe(Effect.flip, Effect.scoped);

/** Starts the engine and returns why its only Worker failed the startup check. */
const failedCheck = (worker: Parameters<typeof engineOf>[0][number]) =>
  Effect.gen(function* () {
    const engine = yield* engineOf([worker]);
    const failures = yield* Context.get(engine, WorkerStatus).startupFailures;
    assert.lengthOf(failures, 1);
    return failures[0]?.message;
  }).pipe(Effect.scoped);

describe("Worker engine selection", () => {
  it.live("runs SSH Workers on the SSH executor, which preflights their machines", () =>
    Effect.gen(function* () {
      const message = yield* failedCheck(unreachable);
      assert.strictEqual(message, 'Can\'t connect to SSH worker "eu-one" at usine@127.0.0.1');
    }),
  );

  it.live("names the variable when a Cloudflare Worker's Access token is not set", () =>
    Effect.gen(function* () {
      const message = yield* failedCheck({
        ...unreachableCloudflare,
        access_client_secret_env: "USINE_TEST_UNSET_ACCESS_SECRET",
      });
      assert.strictEqual(
        message,
        'The orchestrator\'s environment has no USINE_TEST_UNSET_ACCESS_SECRET, which cloudflare worker "cf-one" names in usine.yaml. Set it and restart usine up.',
      );
    }),
  );

  it.live.each([
    { kind: "ssh", workers: [unreachable] },
    { kind: "cloudflare", workers: [unreachableCloudflare] },
  ] as const)(
    "refuses $kind Workers without a GitHub App to label their machines",
    ({ kind, workers }) =>
      Effect.gen(function* () {
        const failure = yield* startupFailure(workers, Option.none());
        assert(failure._tag === "GitHubAppRequiredError", failure._tag);
        assert.strictEqual(failure.kind, kind);
      }),
  );

  it.live("refuses a mix of SSH and Cloudflare Workers at startup", () =>
    Effect.gen(function* () {
      const failure = yield* startupFailure([unreachable, unreachableCloudflare]);
      assert(failure._tag === "UnsupportedWorkerError", failure._tag);
      assert.strictEqual(failure.kind, "ssh");
    }),
  );

  it.live("refuses all-exe.dev Workers, naming the first, before it selects an executor", () =>
    Effect.gen(function* () {
      const messages: Array<unknown> = [];
      const failure = yield* startupFailure([
        { name: "exe-one", kind: "exe.dev" },
        { name: "exe-two", kind: "exe.dev" },
      ]).pipe(
        Effect.withLogger(
          Logger.make<unknown, void>(({ message }) => {
            messages.push(Array.isArray(message) ? message[0] : message);
          }),
        ),
      );
      assert(failure._tag === "UnsupportedWorkerError", failure._tag);
      assert.strictEqual(failure.worker, "exe-one");
      assert.strictEqual(failure.kind, "exe.dev");
      assert.include(messages, "Refused an exe.dev Worker, which no executor runs");
      assert.notInclude(messages, "Running Attempts with the local executor");
    }),
  );
});

const healthy = WorkerName.make("healthy");
const failed = WorkerName.make("failed");
const instanceId = InstanceId.make("0b4e7f3c-5a2d-4c1e-9f6b-8d7a2e1c3b4f");

const productionObservation = (
  directory: InstanceDirectory,
  config: UsineConfig,
  environment: Record<string, string>,
) => {
  const engine = workerEngineLayer(
    directory,
    instanceId,
    config,
    [],
    Option.some(AppId.make(4242)),
  ).pipe(
    Layer.provide(catalogPools),
    Layer.provide(harnessesLive),
    Layer.provide(credentialLayer),
    Layer.provide(schedulerTestLayer),
    Layer.provide(stubAttemptRuntime(new StubStorage())),
    Layer.provide(hostLoginLockLayer),
    Layer.provide(alwaysHoldsLayer),
    Layer.provide(LoopEffects.none),
    Layer.provide(testAppLayer),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: environment }))),
  );
  return OperatorObservation.layer.pipe(
    Layer.provide(memoryWalkthroughReviewStoreLayer),
    Layer.provide(catalogPools),
    Layer.provide(configurationLayer),
    Layer.provide(Layer.merge(idleTriggersLayer, celWithSources)),
    Layer.provideMerge(engine),
    Layer.provideMerge(fixedConfigLayer(config)),
  );
};

const assertCredentialIsolation = (variable: string) =>
  Effect.gen(function* () {
    const status = yield* WorkerStatus;
    const steps = yield* StepExecutor;
    const reads = yield* OperatorObservation;
    const unavailable = yield* status.unavailable;
    assert.strictEqual(unavailable.length, 1);
    assert.strictEqual(unavailable[0]?.worker, failed);
    assert.include(unavailable[0]?.message ?? "", variable);
    const need = (yield* reads.overview).needsYou.find(
      (need) => need._tag === "WorkerPreflightNeed",
    );
    assert(need?._tag === "WorkerPreflightNeed");
    assert.strictEqual(need.worker, failed);
    assert.include(need.message, variable);
    const lease = yield* steps.reserve(RunId.make("healthy-run"), submission(1), Option.none());
    assert.strictEqual(lease.worker, healthy);
    yield* lease.release;
    const currentWorkers = yield* steps.workers;
    assert.deepStrictEqual(currentWorkers, [failed, healthy]);
  });

it.effect(
  "starts the production SSH engine with a missing gateway token and schedules the healthy worker",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-ssh-startup-" });
      const directory = InstanceDirectory.make(currentDirectory);
      // Only the SSH transport is scripted; address resolution, executor, scheduler, and storage are real.
      yield* fs.writeFileString(
        `${directory}/ssh`,
        `#!/bin/sh
case "$*" in
  *'/proc/meminfo'*) printf 'MemTotal: 33554432 kB\nSwapTotal: 0 kB\n' ;;
  *'df -Pk'*) printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 78643200 1048576 73400320 2%% /\n' ;;
  *"'git' '--version'"*) printf 'git version 2.50.0\n' ;;
  *docker*) exit 3 ;;
esac
`,
      );
      yield* fs.chmod(`${directory}/ssh`, 0o755);
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        workers: [
          {
            ...unreachable,
            name: failed,
            gateway: {
              domain: "gw.internal",
              destination: "gateway",
              admin_token_env: "MISSING_GATEWAY_TOKEN",
            },
          },
          { ...unreachable, name: healthy },
        ],
      });
      yield* assertCredentialIsolation("MISSING_GATEWAY_TOKEN").pipe(
        Effect.provide(productionObservation(directory, config, { PATH: directory })),
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it.effect(
  "retries Cloudflare credential initialization through production composition and restores scheduling and attention",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-cf-startup-" });
      const directory = InstanceDirectory.make(currentDirectory);
      const healthRequests: Array<string> = [];
      const fetch: typeof globalThis.fetch = async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        assert.strictEqual(url.pathname, "/v1/health");
        healthRequests.push(url.hostname);
        return Response.json({ protocol: 1, images: ["usine"] });
      };
      const environment = {
        ACCESS_ID: "id",
        HEALTHY_SECRET: "healthy-secret",
      };
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        workers: [
          {
            ...unreachableCloudflare,
            name: failed,
            worker_url: "https://failed.test",
            access_client_id_env: "ACCESS_ID",
            access_client_secret_env: "MISSING_SECRET",
          },
          {
            ...unreachableCloudflare,
            name: healthy,
            worker_url: "https://healthy.test",
            access_client_id_env: "ACCESS_ID",
            access_client_secret_env: "HEALTHY_SECRET",
          },
        ],
      });
      yield* Effect.gen(function* () {
        yield* assertCredentialIsolation("MISSING_SECRET");
        assert.deepStrictEqual(healthRequests, ["healthy.test"]);
        const steps = yield* StepExecutor;
        const status = yield* WorkerStatus;
        const reads = yield* OperatorObservation;
        const waiting = yield* steps
          .reserve(RunId.make("failed-run"), submission(2), Option.some(failed))
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("59 seconds");
        assert.isUndefined(waiting.pollUnsafe());
        Object.assign(environment, { MISSING_SECRET: "repaired-secret" });
        yield* TestClock.adjust("1 second");
        const lease = yield* Fiber.join(waiting);
        assert.strictEqual(lease.worker, failed);
        assert.deepStrictEqual(healthRequests, ["healthy.test", "failed.test"]);
        const currentUnavailable = yield* status.unavailable;
        assert.deepStrictEqual(currentUnavailable, []);
        assert.isFalse(
          (yield* reads.overview).needsYou.some((need) => need._tag === "WorkerPreflightNeed"),
        );
        yield* lease.release;
      }).pipe(
        Effect.provide(productionObservation(directory, config, environment)),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
