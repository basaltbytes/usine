import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { ReadyOverview } from "@usine/api/overview";
import { AgentFailureView } from "@usine/api/run";
import {
  Configuration,
  commit,
  configurationDiff,
  configurationEntities,
} from "@usine/config/configuration";
import { InstancePath } from "@usine/config/file";
import { Settings, UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { ConfigParser } from "@usine/config/parser";
import { CycleGeneration } from "@usine/core/cycle-budget";
import {
  type FactoryEvent,
  FactoryEventCursor,
  FactoryEventSequence,
  factorySource,
  needStream,
} from "@usine/core/factory-event";
import { InstanceDirectory } from "@usine/core/instance";
import { sourceItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import { CursorStore, CursorKey } from "@usine/engine/cursor";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { Claimed, RunEngine, type Submission } from "@usine/engine/engine";
import { FactoryEvents } from "@usine/engine/factory-events";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { LoopSubscriptions } from "@usine/engine/loop-subscriptions";
import { TriggerCondition } from "@usine/engine/trigger-condition";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { PluginError } from "@usine/plugin";
import { FactoryEventListener } from "@usine/plugin/factory-events";
import { Sources } from "@usine/plugin/source";
import { DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { HttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { CiFixRecheck } from "../src/ci/fix-recheck.ts";
import { configurationCodeHost } from "../src/credentials.ts";
import { listenerKey } from "../src/factory/listener.ts";
import { FactorySource } from "../src/factory/source.ts";
import { partitionNeeds } from "../src/operator/attention.ts";
import { RunFailureFact } from "../src/operator/needs/fact.ts";
import { OverviewReader } from "../src/operator/overview/overview.ts";
import { PluginSettingsSource } from "../src/plugins/host/host.ts";
import { HostServices } from "../src/plugins/host/services.ts";
import { TriggerIntakes } from "../src/plugins/intake/intake.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { PluginSettingsChecks } from "../src/plugins/settings-check/settings-check.ts";
import { PluginSupervisor, TriggerSources } from "../src/plugins/supervisor.ts";
import { triggerConditionLayer } from "../src/trigger-condition.ts";
import { repository, instanceWith, testPlugin } from "./plugins/support.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { sourceStateLayer, unusedRunEngine } from "./support/intake.ts";
import {
  emptyCycleBudgets,
  itemProjectionReaderLayer,
  itemProjectionWriterLayer,
  loopControlLayer,
  repositoryLabelProjectionReaderLayer,
  repositoryLabelProjectionWriterLayer,
} from "./support/polling.ts";
import { loadedBundled, bundledRegistry } from "./support/registry.ts";

const parser = ConfigParser.layer.pipe(Layer.provideMerge(MarcbachmannCelLayer));
const loop = (name: string, trigger: string) =>
  ConfigParser.use((parser) =>
    parser.parseLoopFile(
      InstancePath.make("loops/" + name + ".md"),
      `---\ntrigger: { on: ${trigger}, if: 'true' }\nagent: responder\nrepository: acme/demo\n---\nInvestigate.\n`,
    ),
  );

it.effect("quarantines and restores the same stored loop when the factory ceiling changes", () =>
  Effect.gen(function* () {
    const config = yield* ConfigParser;
    const escalation = yield* loop("escalate", "usine.run, depth: 3");
    const original = yield* instanceWith([escalation]);
    const metadata = { actor: Option.none(), message: Option.none(), time: DateTime.makeUnsafe(0) };
    const first = yield* commit(
      config,
      Configuration.empty,
      Configuration.empty.number,
      configurationDiff([], configurationEntities(original)),
      metadata,
    );
    const save = (current: Configuration, maxFactoryDepth: number) => {
      assert(Option.isSome(current.instance));
      const before = LoadedInstance.make({ ...current.instance.value, loops: [] });
      const after = LoadedInstance.make({
        ...before,
        config: UsineConfig.make({
          ...before.config,
          settings: Settings.make({ ...before.config.settings, maxFactoryDepth }),
        }),
      });
      return commit(
        config,
        current,
        current.number,
        configurationDiff(configurationEntities(before), configurationEntities(after)),
        metadata,
      );
    };
    const lowered = yield* save(first.configuration, 2);
    assert(Option.isSome(lowered.configuration.instance));
    const instance = lowered.configuration.instance.value;
    assert.deepStrictEqual(instance.loops, []);
    assert.deepStrictEqual(
      instance.quarantinedLoops.map(({ error }) => error.details?.[0]?.path),
      [["trigger", "depth"]],
    );
    const raised = yield* save(lowered.configuration, 3);
    assert(Option.isSome(raised.configuration.instance));
    assert.deepStrictEqual(raised.configuration.instance.value.quarantinedLoops, []);
    assert.deepStrictEqual(
      raised.configuration.instance.value.loops.map(({ name }) => name),
      [escalation.name],
    );
  }).pipe(Effect.provide(parser.pipe(Layer.provide(bundledRegistry([]))))),
);

const failure = (id: string) =>
  RunFailureFact.make({
    id,
    repository,
    runId: RunId.make(id),
    loop: LoopName.make("build"),
    failure: AgentFailureView.make({ message: "The agent stopped." }),
  });

const listener = (name: string, handle: FactoryEventListener["Service"]["handle"]) =>
  testPlugin(name, {
    streams: [],
    factoryEvents: ["need.opened", "need.closed"],
    layer: Layer.merge(
      Layer.succeed(Sources, { source: Option.none() }),
      Layer.succeed(FactoryEventListener, { handle }),
    ),
  });

it.effect(
  "resumes need subscriptions, skips closed queued needs and keeps delivering during retries",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-factory-",
      });
      const database = localSqliteLayer(InstanceDirectory.make(path));
      const events: FactoryEvent[] = [];
      let attempts = 0;
      const slow = listener("slow", () => {
        attempts++;
        return Effect.fail(PluginError.make({ message: "retry" }));
      });
      const healthy = listener("healthy", (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      );
      const plugins = [slow, healthy];
      const registry = PluginRegistry.loaded.pipe(Layer.provideMerge(loadedBundled(plugins)));
      const catalog = parser.pipe(Layer.provideMerge(registry));
      const needs = [failure("existing")];
      const submitted: Submission[] = [];
      const engine = unusedRunEngine({
        submit: (submission) =>
          Effect.sync(() => {
            submitted.push(submission);
            return Claimed.make({
              eventId: submission.event.id,
              runId: RunId.make("opened-" + submitted.length),
            });
          }),
      });
      const dependencies = Layer.mergeAll(
        catalog,
        sourceStateLayer,
        configurationCodeHost,
        itemProjectionReaderLayer,
        itemProjectionWriterLayer,
        repositoryLabelProjectionReaderLayer,
        repositoryLabelProjectionWriterLayer,
        loopControlLayer(),
        Layer.succeed(CycleBudgets)(emptyCycleBudgets),
        Layer.succeed(RunEngine)(engine),
        Layer.succeed(CiFixRecheck)({ recheck: () => Effect.die("unexpected CI fix") }),
        Layer.succeed(OverviewReader)({
          read: () =>
            Effect.sync(() =>
              ReadyOverview.make({
                projects: [],
                loops: [],
                ...partitionNeeds(needs, [], []),
                webPages: "all",
              }),
            ),
        }),
        HostServices.layer([]),
        PluginSettingsSource.empty,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected HTTP")),
        ),
        Layer.mergeAll(FactoryEvents.layer, CursorStore.layer, LoopSubscriptions.layer).pipe(
          Layer.provideMerge(database),
        ),
      );
      const run = Effect.gen(function* () {
        const alert = yield* loop("alert", "usine.need");
        const closed = yield* loop("closed", "usine.run");
        const catchup = yield* loop("catchup", "usine.need, backfill: true");
        const ordinary = yield* instanceWith([alert, closed]);
        const withBackfill = yield* instanceWith([alert, closed, catchup]);
        const sql = yield* SqlClient.SqlClient;
        const start = (instance: LoadedInstance) =>
          Layer.mergeAll(FactorySource.layer, PluginSupervisor.layer, triggerConditionLayer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                TriggerSources.layer,
                TriggerIntakes.layer,
                PluginSettingsChecks.layer,
              ),
            ),
            Layer.provide(fixedInstanceLayer(instance)),
          );
        const outbox = yield* FactoryEvents;
        const cursors = yield* CursorStore;
        const waitFor = (ready: () => boolean) =>
          TestClock.adjust("100 millis").pipe(
            Effect.andThen(outbox.latest),
            Effect.repeat({ until: ready, times: 300 }),
          );
        const acknowledged = (sequence: FactoryEventSequence) =>
          TestClock.adjust("100 millis").pipe(
            Effect.andThen(cursors.read(listenerKey(healthy.name), FactoryEventCursor)),
            Effect.repeat({ until: (position) => Option.contains(position, sequence), times: 300 }),
            Effect.map((position) => assert.deepStrictEqual(position, Option.some(sequence))),
          );
        const serve = Effect.gen(function* () {
          const supervisor = yield* PluginSupervisor;
          const source = yield* FactorySource;
          yield* Effect.forkScoped(supervisor.run);
          yield* Effect.forkScoped(source.run);
        });
        const first = Effect.gen(function* () {
          yield* serve;
          yield* acknowledged(FactoryEventSequence.make(1));
          assert.deepStrictEqual(submitted, []);
          assert.deepStrictEqual(events, []);
          const sources = yield* TriggerSources;
          assert.deepStrictEqual(sources.owner(needStream), Option.some(factorySource));
          const intakes = yield* TriggerIntakes;
          const subs = yield* intakes.reconcile(slow.name, [needStream], {
            instance: ordinary,
            paused: new Set(),
          });
          const forged = yield* intakes
            .make(slow.name, sources.handlers(slow.name), subs)
            .observe({
              stream: needStream,
              repository: Option.none(),
              ordinal: 1,
              changedAt: Option.some(DateTime.makeUnsafe(1)),
              settledAt: Option.none(),
              item: sourceItemKey(slow.name, ["forged"]),
              cycleGeneration: CycleGeneration.make(0),
              payload: {},
              fingerprint: ["forged"],
              revision: Option.none(),
              loops: Option.none(),
              revokeScope: "all",
            })
            .pipe(Effect.flip);
          assert.include(forged.message, "cannot observe");
        });
        yield* first.pipe(Effect.provide(start(ordinary)), Effect.scoped);
        needs.push(failure("offline"));
        const restart = Effect.gen(function* () {
          yield* serve;
          yield* acknowledged(FactoryEventSequence.make(2));
          yield* waitFor(() => submitted.length > 0 && attempts > 0);
          assert.deepStrictEqual(
            submitted.map(({ loop }) => loop),
            [alert.name],
          );
          const [queued] = submitted;
          assert(queued !== undefined);
          assert.strictEqual(queued.factoryDepth, 1);
          const position = yield* cursors
            .read(
              CursorKey.make("factory-stream:" + needStream),
              Schema.Struct({ sequence: FactoryEventCursor, backfill: Schema.String }),
            )
            .pipe(
              Effect.repeat({
                until: (position) => Option.exists(position, ({ sequence }) => sequence === 2),
                times: 100,
              }),
            );
          assert.isTrue(Option.exists(position, ({ sequence }) => sequence === 2));
          return queued;
        });
        const queued = yield* restart.pipe(Effect.provide(start(ordinary)), Effect.scoped);
        const resume = Effect.gen(function* () {
          yield* serve;
          const recheck = yield* TriggerCondition;
          const open = yield* recheck.recheck(queued);
          assert.strictEqual(open._tag, "Matches");
          assert.isAtLeast(attempts, 1);
          const now = yield* DateTime.now;
          const at = DateTime.formatIso(now);
          const payload = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))({
            repository,
            subject: null,
            run: {
              id: "done",
              loop: "build",
              state: "Failed",
              outcome: null,
              failure: "failed",
              attempts: 1,
              openedAt: at,
              closedAt: at,
              handoff: null,
            },
          });
          yield* sql`INSERT INTO usine_factory_events (kind, subject_key, depth, payload_json, recorded_at) VALUES ('run.closed', 'done', 1, ${payload}, ${at})`;
          needs.pop();
          yield* TestClock.adjust("60 seconds");
          yield* acknowledged(FactoryEventSequence.make(4));
          yield* waitFor(() => submitted.length >= 2);
          assert.deepStrictEqual(
            submitted.map(({ loop }) => loop),
            [alert.name, closed.name],
          );
          assert.isBelow(attempts, 6);
          const [opened, ended] = events;
          assert(opened?._tag === "NeedOpened" && ended?._tag === "NeedClosed");
          assert.strictEqual(opened.id, "offline");
          assert.strictEqual(ended.id, opened.id);
          assert.strictEqual(ended.revision, opened.revision);
          const gone = yield* recheck.recheck(queued);
          assert.strictEqual(gone._tag, "ItemGone");
        });
        yield* resume.pipe(Effect.provide(start(ordinary)), Effect.scoped);
        yield* serve.pipe(
          Effect.andThen(waitFor(() => submitted.length >= 3)),
          Effect.provide(start(withBackfill)),
          Effect.scoped,
        );
        assert.deepStrictEqual(
          submitted.map(({ loop }) => loop),
          [alert.name, closed.name, catchup.name],
        );
        assert.strictEqual(events.length, 2);
      });
      yield* run.pipe(Effect.provide(dependencies));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
