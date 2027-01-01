// @module-tag timing
import { PluginName } from "@usine/core/plugin";
import { jsonKey } from "@usine/core/json-key";
// This synchronous Node crypto boundary requires native key operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { generateKeyPairSync } from "node:crypto";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { PullRequestGrowth } from "@usine/api/needs";
import { BillingPools } from "@usine/core/agent/pool";
import { CycleLimit } from "@usine/core/cycle-budget";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { ConfigurationStore } from "@usine/config/configuration";
import { memoryConfigurationLayer } from "@usine/config/memory";
import { ConfigParser } from "@usine/config/parser";
import { AppCredentials, AppId, GitHubApp, PrivateKey } from "@usine/github/github-app";
import { GitHubAccessInspector } from "@usine/github/diagnosis";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { StepOutputName } from "@usine/core/step/output";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ActivitySequence } from "@usine/core/activity";
import { rawItemRef, ItemKey, PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import { RunEngine, Submission } from "@usine/engine/engine";
import { ActivityLog } from "@usine/engine/activity";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { PullRequestMergeRecord, PullRequestMerges } from "@usine/engine/pull-request-merges";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { LoopEffects } from "@usine/engine/effects";
import { StepExecutor } from "@usine/engine/step-executor";
import {
  Cause,
  Config,
  Context,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schedule,
  type Schema,
  Stream,
} from "effect";
import { EnvHttpProxyAgent, type Dispatcher, getGlobalDispatcher } from "undici";
import { expectTypeOf, vi } from "vitest";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { OutputRetention } from "../src/output-retention.ts";
import { Operator, OperatorObservation } from "../src/operator/operator.ts";
import {
  appRuntimeGitHub,
  gitHubAppLayer,
  operatorObservationLayer,
  type RuntimeGitHub,
  runtimeLayer,
} from "../src/runtime.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { submission, waitFor } from "./local-worker/support.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { testAppLayer } from "./support/github-app.ts";
import { alwaysHoldsLayer } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { sizedPullRequest, sizedPullRequestKey, sizeOf } from "./support/pull-request-size.ts";
import { instance as fixtureInstance, walkthrough } from "./support/task.ts";
import { celWithStreams } from "./support/streams.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./support/instance-folder.ts";
import { gitHubItemKey } from "@usine/github/item";
import {
  gitHubPluginName,
  gitHubPullRequest,
  kindStream,
  payloadLabels as gitHubLabels,
} from "@usine/github/items";
import { gitHubPlugin } from "@usine/plugin-github";
import { gitHubSourceStreams } from "@usine/plugin-github";
import { RunningSources } from "../src/plugins/supervisor.ts";
import { loadedBundled } from "./support/registry.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { shippedPlugins } from "./support/shipped-plugins.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { startupChecked } from "./support/startup-checks.ts";
import { Executor, fullPreflight } from "@usine/executor";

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
        Layer.provide(Layer.merge(loadedBundled(shippedPlugins), SourceFailures.layer)),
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

/**
 * Writes an instance with a board and one loop. Its only Worker is paused, so a Run stays queued
 * with the position that the scheduler reads.
 */
const writeIdleInstance = (root: InstanceDirectory) =>
  writeInstanceFiles(root, [
    [
      "usine.yaml",
      `version: 1
repos:
  - name: basaltbytes/usine
    lanes:
      - name: Ready
        sources: [{ label: ready-for-agent }]
workers:
  - name: local
    kind: local
    paused: true
`,
    ],
    [
      "agents/developer.md",
      "---\nharness: codex\nmodel: gpt-5.6-sol\noptions: { effort: high }\n---\nImplement.\n",
    ],
    [
      "loops/start-dev.md",
      `---
trigger:
  on: github.issue
  if: item.labels.nodes.exists(label, label.name == "ready-for-agent")
agent: developer
---
Work on #{{ item.number }}.
`,
    ],
  ]);

type WorkerEngine = NonNullable<Parameters<typeof runtimeLayer>[4]>;

/** Builds the runtime over the instance folder `root` with the engine of `workerEngine`. */
const buildRuntime = (root: InstanceDirectory, github: RuntimeGitHub, workerEngine: WorkerEngine) =>
  Layer.build(
    runtimeLayer(
      root,
      InstanceId.make("0b6c3e52-8f1d-4a7e-9c2b-5d4e3f2a1b0c"),
      github,
      undefined,
      workerEngine,
    ).pipe(
      Layer.provideMerge(reloadableInstanceLayer(root)),
      Layer.provide(Layer.merge(loadedBundled(shippedPlugins), SourceFailures.layer)),
      Layer.provide(catalogPools),
      Layer.provide(memoryConfigurationLayer),
      Layer.provide(ConfigParser.layer.pipe(Layer.provide(celWithStreams))),
    ),
  ).pipe(Effect.flatMap(startupChecked));

/**
 * Builds the runtime over the instance folder `root`, with its real scheduler on an executor whose
 * preflight passes and that runs nothing.
 */
const buildIdleRuntime = (root: InstanceDirectory, github: RuntimeGitHub) => {
  const passing = Layer.succeed(Executor)({
    kind: "local",
    recover: () => Effect.die("unused"),
    isLive: () => Effect.die("unused"),
    outcome: () => Effect.die("unused"),
    prepare: () => Effect.die("unused"),
    maxReattachMinutes: () => Effect.die("unused"),
    cancel: () => Effect.die("unused"),
    intervene: () => Effect.die("unused"),
    sweep: Effect.void,
    preflight: () => Effect.succeed(fullPreflight),
  });
  return buildRuntime(root, github, (directory, _instanceId, config, brains, _app, database) =>
    engineLayer(directory, database).pipe(
      Layer.provideMerge(stepExecutorLayer(config, brains).pipe(Layer.provide(passing))),
    ),
  );
};

it.live("gives the scheduler the sources that the plugin supervisor attaches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const temporary = yield* fileSystem.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-runtime-sources-",
    });
    const root = InstanceDirectory.make(temporary);
    yield* writeIdleInstance(root);
    const app = yield* Layer.build(gitHubAppLayer(credentials));
    const context = yield* buildIdleRuntime(
      root,
      appRuntimeGitHub({
        app: Context.get(app, GitHubApp),
        id: credentials.appId,
        inspector: Context.get(app, GitHubAccessInspector),
      }),
    );
    const { agents } = yield* Context.get(context, CurrentInstance).get;
    const [developer] = agents;
    assert(developer !== undefined, "the instance has an Agent");
    const submitted = yield* Context.get(context, RunEngine).submit(
      Submission.make({
        source: Option.some(PluginName.make("github")),
        event: Event.make({
          id: EventId.make("event-1"),
          dedupKey: DedupKey.make("dedup-1"),
          payload: { labels: { totalCount: 1, nodes: [{ name: "ready-for-agent" }] } },
          receivedAt: DateTime.makeUnsafe("2026-12-10T08:00:00Z"),
        }),
        itemKey: ItemKey.make("basaltbytes/usine#1"),
        loop: LoopName.make("start-dev"),
        step: StepName.make("implement"),
        approval: "none",
        repository: RepositoryName.make("basaltbytes/usine"),
        revision: RepositoryRevision.make("HEAD"),
        task: AttemptTask.make("Implement issue 1."),
        agent: developer.agent,
      }),
    );
    assert(submitted._tag === "Claimed");
    const lanes = Context.get(context, WorkerStatus).queue.pipe(
      Effect.map((queue) =>
        queue.map(({ runId, position }) => [
          runId,
          Option.getOrNull(Option.map(position.lane, ({ name }): string => name)),
        ]),
      ),
    );
    const queued = yield* lanes.pipe(
      Effect.repeat({ until: (queue) => queue.length > 0, schedule: Schedule.spaced("10 millis") }),
      Effect.timeout("10 seconds"),
    );
    assert.deepStrictEqual(queued, [[submitted.runId, null]]);

    yield* Context.get(context, RunningSources).attach({
      plugin: gitHubPlugin,
      operations: new Map(),
      preflight: Option.none(),
      source: Option.some({
        streams: gitHubSourceStreams,
        describe: (key, stream) => rawItemRef(key, undefined, stream),
        run: () => Effect.never,
        current: Option.some(() => Effect.die("unused")),
        labels: Option.some(gitHubLabels),
        approval: Option.none(),
        refresh: () => Effect.void,
        delivered: Option.none(),
      }),
    });

    const repositioned = yield* lanes.pipe(
      Effect.repeat({
        until: (queue) => queue.every(([, lane]) => lane !== null),
        schedule: Schedule.spaced("10 millis"),
      }),
      Effect.timeout("10 seconds"),
    );
    assert.deepStrictEqual(repositioned, [[submitted.runId, "Ready"]]);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it.live("logs a merge that a member made once, and not again at the read from GitHub", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const temporary = yield* fileSystem.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-runtime-activity-",
    });
    const root = InstanceDirectory.make(temporary);
    yield* writeIdleInstance(root);
    const context = yield* buildIdleRuntime(root, { identity: testAppLayer, app: Option.none() });
    const items = Context.get(context, ItemProjectionWriter);
    const merges = Context.get(context, PullRequestMerges);
    const repository = RepositoryName.make("basaltbytes/usine");
    const itemKey = gitHubItemKey(repository, 12);
    const read = (fields: Schema.JsonObject) => {
      const payload = {
        state: "OPEN",
        merged: false,
        mergedAt: null,
        createdAt: "2026-12-20T10:00:00Z",
        updatedAt: "2026-12-20T10:00:00Z",
        author: { login: "octocat" },
        labels: { totalCount: 0, nodes: [] },
        labelEvents: {},
        headRefOid: "a".repeat(40),
        statusCheckRollup: null,
        reviews: { totalCount: 0, nodes: [] },
        ...fields,
      };
      return items.upsert(
        ItemProjection.make({
          itemKey,
          repository: Option.some(repository),
          source: gitHubPluginName,
          stream: kindStream("pr"),
          ordinal: 12,
          contentHash: ItemContentHash.make(jsonKey(payload)),
          payload,
        }),
      );
    };
    const closed = { state: "CLOSED", updatedAt: "2026-12-24T09:00:00Z" };
    const reopened = { updatedAt: "2026-12-24T09:30:00Z" };
    const merged = {
      state: "MERGED",
      merged: true,
      mergedAt: "2026-12-24T10:00:01Z",
      updatedAt: "2026-12-24T10:00:02Z",
    };
    yield* read({});
    yield* read(closed);
    yield* read(reopened);
    yield* merges.record(
      PullRequestMergeRecord.make({
        repository,
        itemKey,
        pullRequest: PullRequestNumber.make(12),
        head: CommitSha.make("a".repeat(40)),
        commit: CommitSha.make("b".repeat(40)),
        method: "squash",
        mergedBy: OperatorLogin.make("ada"),
        mergedAt: DateTime.makeUnsafe("2026-12-24T10:00:00Z"),
      }),
    );
    yield* read(merged);
    const { entries } = yield* Context.get(context, ActivityLog).page({
      cursor: { _tag: "After", sequence: ActivitySequence.make(0) },
      limit: 10,
      scope: { _tag: "Instance" },
      categories: Option.none(),
      project: Option.none(),
      itemKey: Option.some(itemKey),
      run: Option.none(),
      failed: Option.none(),
    });
    assert.deepStrictEqual(
      entries.map(({ event, actor, at }) => [
        event.type,
        Option.getOrNull(Option.map(actor, ({ kind, name }) => `${kind} ${name}`)),
        DateTime.formatIso(at),
      ]),
      [
        ["item.closed", null, "2026-12-24T09:00:00.000Z"],
        ["item.reopened", null, "2026-12-24T09:30:00.000Z"],
        ["item.merged", "member ada", "2026-12-24T10:00:00.000Z"],
      ],
    );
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

// Catches a runtime whose engine can't read a pull request's size, so that no entry shows growth.
it.live("shows how much a pull request grew since the size that the runtime recorded", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const temporary = yield* fileSystem.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-runtime-growth-",
    });
    const root = InstanceDirectory.make(temporary);
    yield* writeIdleInstance(root);
    const context = yield* buildRuntime(
      root,
      { identity: testAppLayer, app: Option.none() },
      (directory, _instanceId, _config, _brains, _app, database) =>
        engineLayer(directory, database).pipe(
          Layer.provideMerge(Layer.merge(walkthroughExecutor, WorkerStatus.idle)),
        ),
    );
    yield* Context.get(context, RunningSources).attach({
      plugin: gitHubPlugin,
      operations: new Map(),
      preflight: Option.none(),
      source: Option.some({
        streams: gitHubSourceStreams,
        describe: (key, stream) => rawItemRef(key, undefined, stream),
        run: () => Effect.never,
        current: Option.none(),
        labels: Option.some(gitHubLabels),
        approval: Option.none(),
        pullRequest: gitHubPullRequest,
        refresh: () => Effect.void,
        delivered: Option.none(),
      }),
    });
    const items = Context.get(context, ItemProjectionWriter);
    const engine = Context.get(context, RunEngine);
    const review = (round: number) =>
      engine.submit(
        Submission.make({
          ...submission(round),
          itemKey: sizedPullRequestKey,
          repository: RepositoryName.make("basaltbytes/usine"),
          cycleLimit: Option.some(CycleLimit.make(1)),
        }),
      );
    const first = sizeOf(412, 30, "a");
    const current = sizeOf(1303, 116, "b");
    yield* Effect.flatMap(sizedPullRequest(first), items.upsert);
    const opened = yield* review(1);
    assert(opened._tag === "Claimed");
    yield* waitFor(engine, opened.runId, "Succeeded");
    yield* Effect.flatMap(sizedPullRequest(current), items.upsert);
    const blocked = yield* review(2);
    assert.strictEqual(blocked._tag, "CycleBlocked");

    const { needsYou } = yield* Context.get(context, Operator).overview;
    const need = needsYou.find((entry) => entry._tag === "CycleBudgetNeed");
    assert(need?._tag === "CycleBudgetNeed");
    assert.deepStrictEqual(need.growth, PullRequestGrowth.make({ first, current, factor: 3.2 }));
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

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
          Layer.provide(LoopEffects.none),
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
            Layer.provide(loadedBundled(shippedPlugins)),
            Layer.provide(catalogPools),
            Layer.provide(memoryConfigurationLayer),
            Layer.provide(ConfigParser.layer.pipe(Layer.provide(celWithStreams))),
          ),
        ),
      );
    yield* asAda((operator) => operator.saveWalkthroughReview(runId, name, marks));
    const read = yield* asAda((operator) => operator.walkthroughReview(runId, name));
    assert.deepStrictEqual(read, Option.some(marks));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
