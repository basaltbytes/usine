// @module-tag timing
import { FactoryDepth } from "@usine/core/factory-event";
import { ISSUE_INSTRUCTIONS } from "../src/trigger-submission.ts";
import { LoopEffects } from "@usine/engine/effects";
import { jsonKey } from "@usine/core/json-key";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { WorkerName } from "@usine/core/worker";
import { AgentFile } from "@usine/config/agent";
import { ConfigFileError, InstancePath } from "@usine/config/file";
import { Trigger } from "@usine/config/stream";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { LoopName } from "@usine/core/loop";
import { Selector } from "@usine/config/selector";
import { UsineConfig } from "@usine/config/factory";
import { ConfigParser } from "@usine/config/parser";
import { InstanceDirectory } from "@usine/core/instance";
import { RunEngine, Claimed, EnginePersistenceError, type Submission } from "@usine/engine/engine";
import { LoopControl, LoopRuntimeState } from "@usine/engine/loop-control";
import { StepExecutor } from "@usine/engine/step-executor";
import { layer as localEngineLayer } from "@usine/engine/local-sqlite";
import { Source } from "@usine/expression/expression-engine";
import { PluginFailures } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import { testHost } from "@usine/plugin/testing";
import { schedulePlugin } from "@usine/plugin-schedule";
import { Context, DateTime, Effect, FileSystem, Layer, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { fixedInstance } from "./support/current-instance.ts";
import {
  alwaysHoldsLayer,
  itemProjectionReaderLayer,
  itemProjectionWriterLayer,
  noCycleBudgets,
  repositoryLabelProjectionReaderLayer,
  repositoryLabelProjectionWriterLayer,
} from "./support/polling.ts";
import { pluginFailures } from "../src/plugins/host/host.ts";
import { TriggerIntakes } from "../src/plugins/intake/intake.ts";
import { openSourceContext } from "../src/plugins/source/context.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { SourceStatus } from "../src/plugins/source/status.ts";
import { catalogPools } from "./support/pools.ts";
import { appIdentityKind } from "./support/github-app.ts";
import { celWithStreams } from "./support/streams.ts";
import { scheduleStream } from "./support/streams.ts";
import { Cron as CronExpression, TimeZone } from "@usine/core/trigger";
import { intakeLayer } from "./support/intake.ts";

const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
  persona: AgentPersona.make("Implement the issue."),
});

const isSchedulePayload = Schema.is(
  Schema.Struct({
    tick: Schema.Struct({
      scheduledAt: Schema.String,
      scheduledAtLocal: Schema.String,
      cron: CronExpression,
      tz: TimeZone,
    }),
  }),
);

const configWith = (repos: ReadonlyArray<{ readonly name: string; readonly tags?: string[] }>) =>
  Schema.decodeEffect(UsineConfig)({ version: 1, repos });

const scheduleLoop = (
  config: UsineConfig,
  options: {
    readonly cron: string;
    readonly body?: string;
    readonly expression?: string;
    readonly name?: string;
    readonly selectedTag?: string;
    readonly tz?: string;
  },
) =>
  Effect.gen(function* () {
    return LoopFile.make({
      name: LoopName.make(options.name ?? "scheduled-maintenance"),
      trigger: Trigger.make({
        on: scheduleStream.name,
        if: Source.make(options.expression ?? "true"),
        settings: {
          cron: yield* Schema.decodeEffect(CronExpression)(options.cron),
          tz: yield* Schema.decodeEffect(TimeZone)(options.tz ?? "UTC"),
        },
      }),
      selector:
        options.selectedTag === undefined
          ? Option.none()
          : Option.some(
              Selector.make({
                repos: Option.none(),
                tags: Option.some([
                  config.repos
                    .flatMap(({ tags }) => tags)
                    .find((tag) => tag === options.selectedTag) ??
                    assert.fail("missing selected registry tag"),
                ]),
              }),
            ),
      approval: "required",
      step: StepName.make("run"),
      agent: agent.name,
      body: PromptTemplate.make(options.body ?? "Run maintenance for {{ repo.name }}."),
    });
  });

const instanceWith = (config: UsineConfig, loops: ReadonlyArray<LoopFile>) =>
  LoadedInstance.make({
    config,
    agents: [agent],
    invalidAgents: [],
    loops,
    quarantinedLoops: [],
    warnings: [],
  });

/**
 * A loop control that holds `states` and is never changed. Its `states` reads are `read`, when
 * given.
 */
const loopControlOf = (
  states: ReadonlyArray<LoopRuntimeState>,
  read: LoopControl["Service"]["states"] = Effect.succeed(states),
) =>
  Layer.succeed(LoopControl)({
    awaitUnpaused: () => Effect.die("the sources wait for no unpause"),
    isPaused: (loop) => Effect.succeed(states.some((state) => state.loop === loop && state.paused)),
    pause: () => Effect.die("unused"),
    states: read,
    unpause: () => Effect.die("unused"),
  });

/**
 * Starts the schedule plugin's source on `instance` in the test's scope, as the supervisor does:
 * its layer over fake host services whose failures go to the sources' failures, and the core's
 * source context over the test's intake.
 */
const startSchedules = (instance: LoadedInstance) =>
  Effect.gen(function* () {
    const store = yield* SourceFailures;
    const host = Layer.merge(
      testHost(schedulePlugin, { settings: {} }),
      Layer.succeed(PluginFailures)(pluginFailures(schedulePlugin, store)),
    );
    const handlers = yield* Layer.build(schedulePlugin.layer.pipe(Layer.provide(host)));
    const source = Option.getOrThrow(Context.get(handlers, Sources).source);
    const context = yield* openSourceContext(
      {
        intakes: yield* TriggerIntakes,
        instances: fixedInstance(instance),
        loops: yield* LoopControl,
        status: yield* SourceStatus,
      },
      schedulePlugin.name,
      source.streams,
      () => ({
        describe: () => Option.none(),
        factoryDepth: () => Effect.succeed(FactoryDepth.make(0)),
        labels: source.labels,
        approval: source.approval,
      }),
    );
    yield* Effect.forkScoped(source.run(context));
  });

/** Waits for `submissions` to hold `count` submissions, without counting scheduler steps. */
const awaitSubmissions = (submissions: Ref.Ref<ReadonlyArray<Submission>>, count: number) =>
  Effect.gen(function* () {
    for (let spin = 0; (yield* Ref.get(submissions)).length < count; spin += 1) {
      if (spin > 1_000) return yield* Effect.die(`fewer than ${count} ticks were submitted`);
      yield* Effect.yieldNow;
    }
    return yield* Ref.get(submissions);
  });

const fakeLayer = (
  submissions: Ref.Ref<ReadonlyArray<Submission>>,
  options: {
    readonly failRepository?: string;
    readonly parser?: Layer.Layer<ConfigParser>;
    readonly states?: ReadonlyArray<LoopRuntimeState>;
    readonly readStates?: LoopControl["Service"]["states"];
  } = {},
) => {
  const runs = Layer.succeed(RunEngine)({
    awaitingCi: Effect.succeed([]),
    expireCiRerunWatches: Effect.succeed([]),
    watchCiRerun: () => Effect.void,
    settleCi: () => Effect.void,
    resolveFailure: () => Effect.void,
    pickOutcome: () => Effect.void,
    intervene: () => Effect.void,
    approve: () => Effect.die("unused"),
    cancel: () => Effect.die("unused"),
    discardLeftovers: () => Effect.die("unused"),
    inspect: () => Effect.die("unused"),
    reconcile: Effect.die("unused"),
    admitCiFixes: Effect.die("unused"),
    drain: Effect.void,
    waitForUpgrade: () => Effect.void,
    deferForUpgrade: () => Effect.void,
    handover: (meanwhile) => meanwhile,
    startedAt: DateTime.makeUnsafe("2026-08-24T12:00:00Z"),
    attemptPhases: Effect.succeed(new Map()),
    cancelUpgrade: Effect.void,
    upgradeDrain: Effect.succeedNone,
    capacityWaits: Effect.succeed([]),
    retry: () => Effect.die("unused"),
    runAgain: () => Effect.die("unused"),
    revoke: () => Effect.die("unused"),
    submit: (submission) =>
      submission.repository === options.failRepository
        ? Effect.fail(
            EnginePersistenceError.make({
              operation: "record-scheduled-event",
              cause: new Error("database unavailable"),
            }),
          )
        : Ref.update(submissions, (values) => [...values, submission]).pipe(
            Effect.as(
              Claimed.make({
                eventId: submission.event.id,
                runId: RunId.make(`run-${submission.event.id}`),
              }),
            ),
          ),
    transcript: () => Effect.die("unused"),
  });
  const dependencies = Layer.mergeAll(
    appIdentityKind,
    runs,
    loopControlOf(options.states ?? [], options.readStates),
    celWithStreams,
    options.parser ?? ConfigParser.layer.pipe(Layer.provide(celWithStreams)),
    noCycleBudgets,
    itemProjectionReaderLayer,
    itemProjectionWriterLayer,
    repositoryLabelProjectionReaderLayer,
    repositoryLabelProjectionWriterLayer,
  );
  return intakeLayer.pipe(Layer.provideMerge(dependencies));
};

const runtimeLayer = (directory: InstanceDirectory) => {
  const executor = Layer.succeed(StepExecutor)({
    workers: Effect.succeed([WorkerName.make("local")]),
    isLive: () => Effect.succeed(false),
    outcome: () => Effect.succeedNone,
    recover: () => Effect.succeed("found" as const),
    intervene: () => Effect.void,
    interrupt: () => Effect.void,
    occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
    sweep: Effect.void,
    discard: () => Effect.void,
    reserve: () => Effect.die("an approval-gated test run must not reserve a worker"),
    execute: () => Effect.die("an approval-gated test run must not start an Attempt"),
  });
  const engine = localEngineLayer(directory).pipe(
    Layer.provide(catalogPools),
    Layer.provide(executor),
    Layer.provide(alwaysHoldsLayer),
    Layer.provide(LoopEffects.none),
  );
  const dependencies = Layer.mergeAll(
    appIdentityKind,
    engine,
    loopControlOf([]),
    celWithStreams,
    ConfigParser.layer.pipe(Layer.provide(celWithStreams)),
    noCycleBudgets,
    itemProjectionReaderLayer,
    itemProjectionWriterLayer,
    repositoryLabelProjectionReaderLayer,
    repositoryLabelProjectionWriterLayer,
  );
  return intakeLayer.pipe(Layer.provideMerge(dependencies));
};

describe("The schedule plugin in the core", () => {
  it.effect("waits the idle sleep before it reads failed subscriptions again", () =>
    Effect.gen(function* () {
      const config = yield* configWith([{ name: "basaltbytes/usine" }]);
      const loop = yield* scheduleLoop(config, { cron: "* * * * *", name: "nightly" });
      const submissions = yield* Ref.make<ReadonlyArray<Submission>>([]);
      const reads = yield* Ref.make(0);
      // No read of the subscriptions succeeds, so `changed` completes at once.
      const readStates = Ref.update(reads, (count) => count + 1).pipe(
        Effect.andThen(
          Effect.fail(
            EnginePersistenceError.make({
              operation: "read-loop-states",
              cause: new Error("database unavailable"),
            }),
          ),
        ),
      );

      const counts = yield* Effect.gen(function* () {
        yield* startSchedules(instanceWith(config, [loop]));
        for (let turn = 0; turn < 200; turn++) yield* Effect.yieldNow;
        const beforeSleep = yield* Ref.get(reads);
        yield* TestClock.adjust("60 seconds");
        for (let turn = 0; turn < 200; turn++) yield* Effect.yieldNow;
        return [beforeSleep, yield* Ref.get(reads)];
      }).pipe(Effect.scoped, Effect.provide(fakeLayer(submissions, { readStates })));
      assert.deepStrictEqual(counts, [1, 2]);
    }),
  );

  it.effect("ticks no paused schedule loop", () =>
    Effect.gen(function* () {
      const config = yield* configWith([{ name: "basaltbytes/usine" }]);
      const paused = yield* scheduleLoop(config, { cron: "* * * * *", name: "paused" });
      const active = yield* scheduleLoop(config, { cron: "* * * * *", name: "active" });
      const submissions = yield* Ref.make<ReadonlyArray<Submission>>([]);
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:30.000Z"));

      yield* startSchedules(instanceWith(config, [paused, active])).pipe(
        Effect.andThen(awaitSubmissions(submissions, 1)),
        Effect.scoped,
        Effect.provide(
          fakeLayer(submissions, {
            states: [LoopRuntimeState.make({ loop: paused.name, paused: true })],
          }),
        ),
      );
      assert.deepStrictEqual(
        (yield* Ref.get(submissions)).map(({ loop }) => loop),
        [active.name],
      );
    }),
  );

  it.effect("opens one run per tick for a schedule with an explicit work repository", () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 2,
        repos: [{ name: "acme/one" }, { name: "acme/two" }],
        projects: [{ id: "app", name: "App", repositories: ["acme/one"] }],
      });
      const loop = LoopFile.make({
        ...(yield* scheduleLoop(config, { cron: "0 3 * * *", name: "app/nightly" })),
        repository: Option.some(RepositoryName.make("acme/one")),
      });
      const submissions = yield* Ref.make<ReadonlyArray<Submission>>([]);
      yield* TestClock.setTime(Date.parse("2026-08-31T03:00:30.000Z"));
      yield* startSchedules(instanceWith(config, [loop])).pipe(
        Effect.andThen(TestClock.adjust("1 second")),
        Effect.scoped,
        Effect.provide(fakeLayer(submissions)),
      );
      assert.deepStrictEqual(
        (yield* Ref.get(submissions)).map(({ repository }) => repository),
        ["acme/one"],
      );
    }),
  );

  it.effect("keeps the scheduled event dedup key and uses a schedule item key", () =>
    Effect.gen(function* () {
      const config = yield* configWith([{ name: "BasaltBytes/Usine" }]);
      const loop = yield* scheduleLoop(config, { cron: "0 9 * * *", name: "nightly" });
      const submissions = yield* Ref.make<ReadonlyArray<Submission>>([]);
      yield* TestClock.setTime(Date.parse("2026-08-31T09:00:30.000Z"));

      const submitted = yield* startSchedules(instanceWith(config, [loop])).pipe(
        Effect.andThen(awaitSubmissions(submissions, 1)),
        Effect.scoped,
        Effect.provide(fakeLayer(submissions)),
      );
      // The strings the schedule triggers built before the intake, for the 09:00 UTC tick.
      const key = '["nightly","basaltbytes/usine","2026-08-31T09:00:00.000Z"]';
      assert.deepStrictEqual(
        submitted.map(({ event, itemKey, cycleLimit }): ReadonlyArray<unknown> => [
          event.id,
          event.dedupKey,
          itemKey,
          cycleLimit,
        ]),
        [[key, key, '["schedule","basaltbytes/usine"]', Option.none()]],
      );
    }),
  );

  it.effect(
    "evaluates each selected repository's tick with the loop's condition and approval",
    () =>
      Effect.gen(function* () {
        const config = yield* configWith([
          { name: "basaltbytes/one", tags: ["active"] },
          { name: "basaltbytes/two", tags: ["active"] },
          { name: "basaltbytes/idle", tags: ["inactive"] },
        ]);
        const loop = LoopFile.make({
          ...(yield* scheduleLoop(config, {
            cron: "0 9 * * *",
            tz: "Europe/Warsaw",
            selectedTag: "active",
            expression: 'item.tick.tz == "Europe/Warsaw" && repo.owner == "basaltbytes"',
          })),
          approval: Source.make(
            'item.tick.tz == "Europe/Warsaw" && repo.name == "basaltbytes/two"',
          ),
        });
        const submissions = yield* Ref.make<ReadonlyArray<Submission>>([]);
        yield* TestClock.setTime(Date.parse("2026-08-31T08:45:30.000Z"));

        const captured = yield* startSchedules(instanceWith(config, [loop])).pipe(
          Effect.andThen(awaitSubmissions(submissions, 2)),
          Effect.scoped,
          Effect.provide(fakeLayer(submissions)),
        );
        assert(captured.every((submission) => submission.revision === "HEAD"));
        assert.deepStrictEqual(
          captured.map(({ repository, approval }) => [repository, approval]),
          [
            ["basaltbytes/one", "none"],
            ["basaltbytes/two", "required"],
          ],
        );
        for (const submission of captured) {
          assert.strictEqual(
            submission.task,
            `Run maintenance for ${submission.repository}.${ISSUE_INSTRUCTIONS}`,
          );
          assert.strictEqual(submission.agent.name, agent.name);
          assert.strictEqual(submission.agent.brain.model, agent.model);
          assert.strictEqual(
            submission.itemKey,
            jsonKey(["schedule", submission.repository.toLowerCase()]),
          );
        }
      }),
  );

  it.effect("reports one repository's failed tick without stopping its siblings", () =>
    Effect.gen(function* () {
      const config = yield* configWith([
        { name: "basaltbytes/failing" },
        { name: "basaltbytes/healthy" },
      ]);
      const loop = yield* scheduleLoop(config, { cron: "0 0 1 1 *" });
      const submissions = yield* Ref.make<ReadonlyArray<Submission>>([]);
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:00.000Z"));

      yield* Effect.gen(function* () {
        yield* startSchedules(instanceWith(config, [loop]));
        yield* awaitSubmissions(submissions, 1);
        const current = SourceFailures.use((failures) => failures.current);
        for (let spin = 0; spin < 1_000 && (yield* current).length === 0; spin += 1) {
          yield* Effect.yieldNow;
        }
        const reported = yield* current;
        assert.deepStrictEqual(
          reported.map(({ plugin, failure }) => [plugin, failure.code, failure.data["errorTag"]]),
          [["schedule", "schedule.tick_failed", "PluginError"]],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(fakeLayer(submissions, { failRepository: "basaltbytes/failing" })),
      );
      assert.deepStrictEqual(
        (yield* Ref.get(submissions)).map(({ repository }) => repository),
        ["basaltbytes/healthy"],
      );
    }),
  );

  it.effect("isolates one loop's prompt rendering failure from sibling schedules", () =>
    Effect.gen(function* () {
      const config = yield* configWith([{ name: "basaltbytes/usine" }]);
      const broken = yield* scheduleLoop(config, {
        cron: "0 0 1 1 *",
        name: "broken-prompt",
        body: "Run {{ item.tick.missing }}.",
      });
      const healthy = yield* scheduleLoop(config, { cron: "0 0 1 1 *", name: "healthy-prompt" });
      const submissions = yield* Ref.make<ReadonlyArray<Submission>>([]);
      const parser = Layer.succeed(ConfigParser)({
        checkLoopDraft: () => Effect.die("unused"),
        parseAgentFile: () => Effect.die("unused"),
        parseLoopFile: () => Effect.die("unused"),
        parseUsineYaml: () => Effect.die("unused"),
        decodeUsineYaml: () => Effect.die("unused"),
        checkRule: () => Effect.die("unused"),
        pluginEntryProblems: () => [],
        isBundled: () => false,
        invalidEffects: () => Option.none(),
        allowsLabelChanges: () => false,
        unknownStream: () => Option.none(),
        unloadedStream: () => Option.none(),
        configWarnings: () => Effect.succeed([]),
        renderPrompt: (loop) =>
          loop.name === broken.name
            ? Effect.fail(
                ConfigFileError.make({
                  file: InstancePath.make(`loops/${loop.name}.md`),
                  stage: "expression",
                  expression: Option.some(Source.make("item.tick.missing")),
                  message: "No such key: missing",
                }),
              )
            : Effect.succeed(`Rendered ${loop.name}.`),
      });
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:00.000Z"));

      yield* Effect.gen(function* () {
        yield* startSchedules(instanceWith(config, [broken, healthy]));
        const captured = yield* awaitSubmissions(submissions, 1);
        assert.deepStrictEqual(
          captured.map(({ loop, task }) => ({ loop, task })),
          [{ loop: healthy.name, task: `Rendered ${healthy.name}.${ISSUE_INSTRUCTIONS}` }],
        );
        // The intake reports the loop's failure as a failure of the schedule source.
        const failures = yield* SourceFailures.use(({ current }) => current);
        assert.strictEqual(failures.length, 1);
        assert.strictEqual(failures[0]?.plugin, "schedule");
        assert.deepStrictEqual(failures[0]?.failure.loop, Option.some(broken.name));
        assert.strictEqual(failures[0]?.failure.data["errorTag"], "ConfigFileError");
        assert.strictEqual(
          failures[0]?.failure.message,
          `Loop "broken-prompt": prompt {{ item.tick.missing }} failed on schedule in basaltbytes/usine: No such key: missing`,
        );
      }).pipe(Effect.scoped, Effect.provide(fakeLayer(submissions, { parser })));
    }),
  );

  it.live("deduplicates one scheduled Event across engine restarts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-schedules-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const config = yield* configWith([{ name: "basaltbytes/usine" }]);
      const instance = instanceWith(config, [yield* scheduleLoop(config, { cron: "0 0 1 1 *" })]);

      /** Starts the source on a new engine over `directory`, and returns its first tick's run. */
      const firstRun = Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runs = yield* Ref.make<ReadonlyArray<RunId>>([]);
        const recording = Layer.succeed(RunEngine)({
          ...engine,
          submit: (submission) =>
            engine
              .submit(submission)
              .pipe(
                Effect.tap((result) =>
                  result._tag === "Claimed"
                    ? Ref.update(runs, (ids) => [...ids, result.runId])
                    : Effect.void,
                ),
              ),
        });
        yield* startSchedules(instance).pipe(
          Effect.provide(Layer.fresh(intakeLayer).pipe(Layer.provideMerge(recording))),
        );
        for (let spin = 0; (yield* Ref.get(runs)).length === 0; spin += 1) {
          if (spin > 500) return yield* Effect.die("the tick was never claimed");
          yield* Effect.sleep("10 millis");
        }
        const [runId] = yield* Ref.get(runs);
        assert(runId !== undefined);
        const snapshot = yield* engine.inspect(runId);
        assert(isSchedulePayload(snapshot.event.payload));
        assert.deepStrictEqual(Object.keys(snapshot.event.payload), ["tick"]);
        return runId;
      }).pipe(Effect.scoped, Effect.provide(runtimeLayer(directory)));

      const first = yield* firstRun;
      const afterRestart = yield* firstRun;
      assert.strictEqual(afterRestart, first);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
