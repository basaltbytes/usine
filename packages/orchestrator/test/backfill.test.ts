// @module-tag git
// @module-tag timing
import { FactoryDepth } from "@usine/core/factory-event";
import { EffectRegistry } from "@usine/config/effect";
import { configurationCodeHost } from "../src/credentials.ts";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { StreamCatalog, Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import {
  Environment,
  ObjectField,
  ObjectType,
  Source,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { InstanceDirectory } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
import { PluginName, type StreamName, StreamName as StreamNameSchema } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { Claimed, RunEngine, type Submission } from "@usine/engine/engine";
import {
  type ItemProjection,
  ItemProjectionReader,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { LoopControl } from "@usine/engine/loop-control";
import { LoopSubscriptions } from "@usine/engine/loop-subscriptions";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import type { Observation } from "@usine/plugin/source";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { LIVE_TEST_TIMEOUT, submission, waitFor, withLocalEngine } from "./local-worker/support.ts";
import { shippedStreams } from "./support/shipped-plugins.ts";
import { observedGitHubItem } from "./support/observations.ts";
import { gitHubPluginName } from "@usine/github/items";
import { gitHubSourceStreams } from "@usine/plugin-github";
import { issueStream } from "@usine/plugin-github";
import { type SourceHandlers, TriggerIntakes } from "../src/plugins/intake/intake.ts";
import { ItemKey, sourceItemKey } from "@usine/core/item";
import { gitHubItemKey } from "@usine/github/item";
import { gitHubHandlers, sourceStateLayer, unusedRunEngine } from "./support/intake.ts";
import {
  emptyCycleBudgets,
  repositoryLabelProjectionReaderLayer,
  repositoryLabelProjectionWriterLayer,
} from "./support/polling.ts";

const repository = RepositoryName.make("acme/demo");

/** A test plugin's stream of alerts, which declares that a loop doesn't backfill by default. */
const alertStream: StreamDescriptor = {
  name: StreamNameSchema.make("test.alert"),
  label: "alert",
  settings: Schema.Struct({}),
  settingFields: [],
  environment: Environment.make({
    types: [
      ObjectType.make({
        name: "Alert",
        fields: [ObjectField.make({ name: "title", type: TypeReference.make("string") })],
      }),
    ],
    variables: [Variable.make({ name: "item", type: TypeReference.make("Alert") })],
  }),
  condition: "unless-labels",
  repository: "none",
  subject: "item",
  labels: false,
  pullRequest: false,
  backfill: false,
  loopKeys: [],
};

const testPlugin = PluginName.make("test");
const testHandlers: SourceHandlers = {
  describe: () => Option.none(),
  factoryDepth: () => Effect.succeed(FactoryDepth.make(0)),
  labels: Option.none(),
  approval: Option.none(),
};

const agent = AgentFile.make({
  name: AgentName.make("responder"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
  persona: AgentPersona.make("Investigate the alert."),
});

/** A loop named `respond` on `stream`, which takes the stream's backfill unless `backfill` is given. */
const loopOn = (stream: StreamName, backfill: Option.Option<boolean> = Option.none()) =>
  LoopFile.make({
    name: LoopName.make("respond"),
    repository: stream === alertStream.name ? Option.some(repository) : Option.none(),
    trigger: Option.match(backfill, {
      onNone: () => Trigger.make({ on: stream, if: Source.make("true") }),
      onSome: (value) => Trigger.make({ on: stream, if: Source.make("true"), backfill: value }),
    }),
    selector: Option.none(),
    approval: "none",
    step: StepName.make("run"),
    agent: agent.name,
    body: PromptTemplate.make("Look at {{ item.title }}."),
  });

const setTime = (iso: string) => TestClock.setTime(DateTime.makeUnsafe(iso).epochMilliseconds);

/** The test source's observation of alert `number` as it last changed at `changedAt`. */
const alert = (number: number, changedAt: string): Observation => ({
  stream: alertStream.name,
  repository: Option.none(),
  ordinal: number,
  settledAt: Option.none(),
  item: sourceItemKey(testPlugin, [number]),
  cycleGeneration: CycleGeneration.make(0),
  payload: { number, title: "Disk full", changedAt },
  changedAt: Option.some(DateTime.makeUnsafe(changedAt)),
  fingerprint: [repository, number, changedAt],
  revision: Option.none(),
  loops: Option.none(),
  revokeScope: "all",
});

/**
 * Returns the intake of `plugin`'s source for an instance running `loop`, read as a cycle reads it:
 * the paused loops from `LoopControl`, then the subscriptions.
 */
const openIntake = (
  plugin: PluginName,
  streams: ReadonlyArray<StreamName>,
  handlers: SourceHandlers,
  loop: LoopFile,
) =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: [{ name: repository }],
    });
    const instance = LoadedInstance.make({
      config,
      agents: [agent],
      invalidAgents: [],
      loops: [loop],
      quarantinedLoops: [],
      warnings: [],
    });
    const states = yield* (yield* LoopControl).states;
    const paused = new Set(states.filter((state) => state.paused).map((state) => state.loop));
    const intakes = yield* TriggerIntakes;
    const subscriptions = yield* intakes.reconcile(plugin, streams, { instance, paused });
    return intakes.make(plugin, handlers, subscriptions);
  });

const openAlertIntake = (loop: LoopFile) =>
  openIntake(testPlugin, [alertStream.name], testHandlers, loop);

const catalog = StreamCatalog.make([...shippedStreams, alertStream]).pipe(Layer.orDie);
const alertIntakes = TriggerIntakes.layer.pipe(
  Layer.provideMerge(sourceStateLayer),
  Layer.provide(configurationCodeHost),
  Layer.provide(
    ConfigParser.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(MarcbachmannCelLayer, catalog, Layer.succeed(EffectRegistry, { specs: [] })),
      ),
    ),
  ),
);

/**
 * Runs `test` with the intake over a fresh runtime database for loop pause states and
 * subscriptions, and a run engine and projection writer that record what they receive.
 */
const withIntake = <A, E, R>(
  test: (recorded: {
    readonly submitted: ReadonlyArray<Submission>;
    readonly projections: ReadonlyArray<ItemProjection>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const temporary = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-backfill-",
    });
    const directory = InstanceDirectory.make(temporary);
    const submitted: Array<Submission> = [];
    const projections: Array<ItemProjection> = [];
    const runs = unusedRunEngine({
      submit: (submission) =>
        Effect.sync(() => {
          submitted.push(submission);
          return Claimed.make({
            eventId: submission.event.id,
            runId: RunId.make(`run-${submitted.length}`),
          });
        }),
    });
    const runtime = Layer.mergeAll(LoopControl.layer, LoopSubscriptions.layer).pipe(
      Layer.provide(localSqliteLayer(directory)),
      Layer.provide(NodeServices.layer),
    );
    const dependencies = Layer.mergeAll(
      Layer.succeed(CycleBudgets)(emptyCycleBudgets),
      Layer.succeed(RunEngine)(runs),
      Layer.succeed(ItemProjectionWriter)({
        upsert: (item) => Effect.sync(() => projections.push(item)).pipe(Effect.as(true)),
        markGone: () => Effect.succeed(true),
      }),
      Layer.succeed(ItemProjectionReader)({
        get: () => Effect.succeedNone,
        list: () => Effect.succeed([]),
        target: (id) => Effect.succeed({ kind: "item", id }),
        unsettled: () => Effect.succeed([]),
      }),
      repositoryLabelProjectionReaderLayer,
      repositoryLabelProjectionWriterLayer,
    );
    return yield* test({ submitted, projections }).pipe(
      Effect.provide(alertIntakes.pipe(Layer.provideMerge(runtime), Layer.provide(dependencies))),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("Alert intake", () => {
  it.effect("refuses to observe or mark gone a bare key or another plugin's item", () =>
    withIntake(({ projections, submitted }) =>
      Effect.gen(function* () {
        const intake = yield* openAlertIntake(loopOn(alertStream.name));
        const observation = alert(7, "2026-12-10T09:00:00Z");
        for (const item of [gitHubItemKey(repository, 7), ItemKey.make("7")]) {
          const observed = yield* Effect.flip(intake.contract.observe({ ...observation, item }));
          const gone = yield* Effect.flip(
            intake.contract.gone(alertStream.name, Option.none(), item),
          );
          for (const error of [observed, gone]) {
            assert.strictEqual(error._tag, "PluginError");
            assert.include(error.message, "namespace");
          }
        }
        assert.deepStrictEqual(projections, []);
        assert.deepStrictEqual(submitted, []);
      }),
    ),
  );

  it.effect("rejects fractional ordinals before writing an item projection", () =>
    withIntake(({ projections }) =>
      Effect.gen(function* () {
        const intake = yield* openAlertIntake(loopOn(alertStream.name));
        const error = yield* Effect.flip(
          intake.observe({
            ...alert(7, "2026-12-10T09:00:00Z"),
            ordinal: 1765357200.5,
          }),
        );
        assert.strictEqual(error._tag, "PluginError");
        assert.include(error.message, "ordinal");
        assert.deepStrictEqual(projections, []);
      }),
    ),
  );

  it.effect("rejects a repository on an unscoped stream before storing the projection", () =>
    withIntake(({ projections }) =>
      Effect.gen(function* () {
        const intake = yield* openAlertIntake(loopOn(alertStream.name));
        const error = yield* intake
          .observe({
            ...alert(7, "2026-12-10T09:00:00Z"),
            repository: Option.some(repository),
          })
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "PluginError");
        assert.include(error.message, "wrong repository scope");
        assert.deepStrictEqual(projections, []);
      }),
    ),
  );

  it.live(
    "routes a reset from an exhausted budget only to the submitting plugin",
    () =>
      withLocalEngine({}, ({ engine }) =>
        Effect.gen(function* () {
          const budgets = yield* CycleBudgets;
          const loop = LoopFile.make({
            ...loopOn(alertStream.name, Option.some(true)),
            maxCycles: CycleLimit.make(1),
          });
          const intake = yield* openAlertIntake(loop);
          const first = alert(42, "2026-12-10T09:00:00Z");
          const [claimed] = (yield* intake.observe(first)).submissions;
          assert(claimed?._tag === "Claimed");
          yield* waitFor(engine, claimed.runId, "Succeeded");
          const [blocked] = (yield* intake.observe(alert(42, "2026-12-10T10:00:00Z"))).submissions;
          assert(blocked?._tag === "CycleBlocked");
          yield* budgets.reset(blocked.ask.id, submission(3).event);
          const pending = yield* budgets.pendingResets;
          yield* budgets.markResetsSeen(pending);
          const github = yield* openIntake(
            gitHubPluginName,
            gitHubSourceStreams,
            gitHubHandlers("app"),
            loopOn(issueStream.name),
          );
          const githubResets = yield* github.resets;
          assert.deepStrictEqual(githubResets, []);
          const owned = yield* intake.resets;
          assert.deepStrictEqual(
            owned.map(({ item }) => item),
            [first.item],
          );
        }).pipe(Effect.provide(alertIntakes)),
      ),
    LIVE_TEST_TIMEOUT,
  );
});

describe("Backfill", () => {
  it.effect(
    "on a stream without backfill, an item unchanged since the loop's since opens no run until it changes",
    () =>
      withIntake(({ submitted, projections }) =>
        Effect.gen(function* () {
          yield* setTime("2026-12-10T10:00:00Z");
          const intake = yield* openAlertIntake(loopOn(alertStream.name));

          const old = yield* intake.observe(alert(7, "2026-12-10T09:00:00Z"));
          assert.deepStrictEqual(old, { submissions: [], revokedRuns: 0, failures: [] });
          assert.strictEqual(submitted.length, 0);
          // The item's projection is still written.
          assert.deepStrictEqual(
            projections.map(({ itemKey }) => itemKey),
            [sourceItemKey(testPlugin, [7])],
          );

          const changed = yield* intake.observe(alert(7, "2026-12-10T10:30:00Z"));
          assert.strictEqual(changed.submissions.length, 1);
          assert.deepStrictEqual(
            submitted.map(({ loop, itemKey }) => [loop, itemKey]),
            [["respond", sourceItemKey(testPlugin, [7])]],
          );
        }),
      ),
  );

  it.effect(
    "a loop with backfill: true opens a run for an item that changed before its since",
    () =>
      withIntake(({ submitted }) =>
        Effect.gen(function* () {
          yield* setTime("2026-12-10T10:00:00Z");
          const intake = yield* openAlertIntake(loopOn(alertStream.name, Option.some(true)));
          const result = yield* intake.observe(alert(7, "2026-12-10T09:00:00Z"));
          assert.strictEqual(result.submissions.length, 1);
          assert.strictEqual(submitted[0]?.repository, repository);
          assert.deepStrictEqual(submitted[0]?.source, Option.some(testPlugin));
          assert.strictEqual(submitted.length, 1);
        }),
      ),
  );

  it.effect("unpausing the loop moves its since past the changes made while it was paused", () =>
    withIntake(({ submitted }) =>
      Effect.gen(function* () {
        const loop = loopOn(alertStream.name);
        const control = yield* LoopControl;
        yield* setTime("2026-12-10T10:00:00Z");
        yield* openAlertIntake(loop);
        yield* setTime("2026-12-10T11:00:00Z");
        yield* control.pause(loop.name);

        // While the loop is paused, the intake routes nothing to it.
        yield* setTime("2026-12-10T11:30:00Z");
        const whilePaused = yield* openAlertIntake(loop);
        yield* whilePaused.observe(alert(7, "2026-12-10T11:30:00Z"));
        assert.strictEqual(submitted.length, 0);

        yield* setTime("2026-12-10T12:00:00Z");
        yield* control.unpause(loop.name);
        yield* setTime("2026-12-10T12:01:00Z");
        const intake = yield* openAlertIntake(loop);
        // It changed after the loop was created, but before the unpause.
        const missed = yield* intake.observe(alert(7, "2026-12-10T11:30:00Z"));
        assert.deepStrictEqual(missed.submissions, []);
        assert.strictEqual(submitted.length, 0);

        const changed = yield* intake.observe(alert(7, "2026-12-10T12:30:00Z"));
        assert.strictEqual(changed.submissions.length, 1);
      }),
    ),
  );

  it.effect("a github.issue loop that sets nothing opens runs for issues older than the loop", () =>
    withIntake(({ submitted }) =>
      Effect.gen(function* () {
        yield* setTime("2026-12-10T10:00:00Z");
        const intake = yield* openIntake(
          gitHubPluginName,
          gitHubSourceStreams,
          gitHubHandlers("app"),
          loopOn(issueStream.name),
        );
        const observation = yield* observedGitHubItem(
          repository,
          {
            stream: issueStream.name,
            item: gitHubItemKey(repository, 28),
            number: 28,
            contentHash: "0".repeat(64),
            payload: {
              number: 28,
              title: "An issue opened before the loop",
              state: "OPEN",
              updatedAt: "2026-12-01T10:00:00Z",
              labels: { totalCount: 0, nodes: [] },
              labelEvents: {},
            },
          },
          CycleGeneration.make(0),
        );
        const result = yield* intake.observe(observation);
        assert.strictEqual(result.submissions.length, 1);
        assert.deepStrictEqual(
          submitted.map(({ itemKey }) => itemKey),
          [gitHubItemKey(repository, 28)],
        );
      }),
    ),
  );
});
