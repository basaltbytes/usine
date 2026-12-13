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
  FactoryDepth,
  FactoryEventCursor,
  FactoryEventSequence,
  factorySource,
  needStream,
  runStream,
  RunClosed,
} from "@usine/core/factory-event";
import { InstanceDirectory } from "@usine/core/instance";
import { rawItemRef, sourceItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import type { StreamName } from "@usine/core/plugin";
import { RunId } from "@usine/core/run";
import { CursorStore, CursorKey } from "@usine/engine/cursor";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { Claimed, RunEngine, type Submission } from "@usine/engine/engine";
import { FactoryEvents } from "@usine/engine/factory-events";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { LoopSubscriptions } from "@usine/engine/loop-subscriptions";
import { TriggerCondition } from "@usine/engine/trigger-condition";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { gitHubItemKey } from "@usine/github/item";
import { gitHubPluginName, issueStreamName } from "@usine/github/items";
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
import { type AnyPlugin, PluginRegistry } from "../src/plugins/registry.ts";
import { PluginSettingsChecks } from "../src/plugins/settings-check/settings-check.ts";
import { PluginSupervisor, TriggerSources } from "../src/plugins/supervisor.ts";
import { triggerConditionLayer } from "../src/trigger-condition.ts";
import { repository, instanceWith, testPlugin } from "./plugins/support.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { sourceStateLayer, unusedRunEngine } from "./support/intake.ts";
import {
  emptyCycleBudgets,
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

const setup = (plugins: ReadonlyArray<AnyPlugin>, needs: ReadonlyArray<RunFailureFact>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-factory-",
    });
    const database = localSqliteLayer(InstanceDirectory.make(path));
    const registry = PluginRegistry.loaded.pipe(Layer.provideMerge(loadedBundled(plugins)));
    const catalog = parser.pipe(Layer.provideMerge(registry));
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
      Layer.mergeAll(
        FactoryEvents.layer,
        CursorStore.layer,
        LoopSubscriptions.layer,
        ItemProjectionReader.layer,
        ItemProjectionWriter.layer,
      ).pipe(Layer.provideMerge(database)),
    );
    return { dependencies, submitted };
  });

const start = (instance: LoadedInstance) =>
  Layer.mergeAll(FactorySource.layer, PluginSupervisor.layer, triggerConditionLayer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(TriggerSources.layer, TriggerIntakes.layer, PluginSettingsChecks.layer),
    ),
    Layer.provide(fixedInstanceLayer(instance)),
  );

const waitForSequence = <E>(
  read: Effect.Effect<FactoryEventCursor | undefined, E>,
  sequence: FactoryEventSequence,
) =>
  TestClock.adjust("100 millis").pipe(
    Effect.andThen(read),
    Effect.repeat({ until: (current) => current === sequence, times: 300 }),
    Effect.map((current) => assert.strictEqual(current, sequence)),
  );

const readThrough = (stream: StreamName, sequence: FactoryEventSequence) =>
  CursorStore.use((cursors) =>
    waitForSequence(
      cursors
        .read(
          CursorKey.make("factory-stream:" + stream),
          Schema.Struct({ sequence: FactoryEventCursor, backfill: Schema.String }),
        )
        .pipe(Effect.map((position) => Option.getOrUndefined(position)?.sequence)),
      sequence,
    ),
  );

it.effect(
  "skips closures at subscription time and above the loop depth, and preserves the subject's projection",
  () =>
    Effect.gen(function* () {
      const { dependencies, submitted } = yield* setup([], []);
      yield* Effect.gen(function* () {
        const closed = yield* loop("closed", "usine.run");
        const instance = yield* instanceWith([closed]);
        const issue = ItemProjection.make({
          itemKey: gitHubItemKey(repository, 42),
          repository: Option.some(repository),
          source: gitHubPluginName,
          stream: issueStreamName,
          ordinal: 42,
          contentHash: ItemContentHash.make("issue-42"),
          payload: { title: "Build fails", state: "OPEN" },
        });
        const subject = rawItemRef(issue.itemKey, issue.source, issue.stream);
        yield* (yield* ItemProjectionWriter).upsert(issue);
        const sql = yield* SqlClient.SqlClient;
        const close = (id: RunId, depth: FactoryDepth, ref = Option.some(subject)) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const payload = yield* Schema.encodeEffect(Schema.fromJsonString(RunClosed))({
              repository,
              subject: ref,
              itemKey: issue.itemKey,
              run: {
                id,
                loop: LoopName.make("build"),
                state: "Failed",
                outcome: Option.none(),
                failure: Option.some("failed"),
                attempts: 1,
                openedAt: now,
                closedAt: now,
                handoff: Option.none(),
              },
            });
            yield* sql`INSERT INTO usine_factory_events (kind, subject_key, depth, payload_json, recorded_at) VALUES ('run.closed', ${id}, ${depth}, ${payload}, ${DateTime.formatIso(now)})`;
          });
        yield* Effect.gen(function* () {
          const intakes = yield* TriggerIntakes;
          yield* intakes.reconcile(factorySource, [runStream], { instance, paused: new Set() });
          yield* close(RunId.make("existing"), FactoryDepth.make(1));
          yield* TestClock.adjust("1 second");
          yield* close(RunId.make("too-deep"), FactoryDepth.make(2));
          yield* close(RunId.make("eligible"), FactoryDepth.make(1));
          yield* Effect.forkScoped((yield* FactorySource).run);
          yield* readThrough(runStream, FactoryEventSequence.make(3));
          assert.deepStrictEqual(
            submitted.map(({ loop, itemKey, subject, factoryDepth }) => [
              loop,
              itemKey,
              subject,
              factoryDepth,
            ]),
            [[closed.name, issue.itemKey, Option.some(subject), 1]],
          );
          assert.deepInclude(submitted[0]?.event.payload, { sequence: 3 });
          yield* close(RunId.make("without-subject"), FactoryDepth.make(1), Option.none());
          yield* readThrough(runStream, FactoryEventSequence.make(4));
          assert.strictEqual(submitted[1]?.itemKey, issue.itemKey);
          assert.deepStrictEqual(submitted[1]?.subject, Option.none());
          const stored = yield* (yield* ItemProjectionReader).get(issue.itemKey);
          assert.deepStrictEqual(stored, Option.some(issue));
        }).pipe(Effect.provide(start(instance)), Effect.scoped);
      }).pipe(Effect.provide(dependencies));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "resumes need subscriptions, skips closed queued needs and keeps delivering during retries",
  () =>
    Effect.gen(function* () {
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
      const needs = [failure("existing")];
      const { dependencies, submitted } = yield* setup(plugins, needs);
      const run = Effect.gen(function* () {
        const alert = yield* loop("alert", "usine.need");
        const catchup = yield* loop("catchup", "usine.need, backfill: true");
        const ordinary = yield* instanceWith([alert]);
        const withBackfill = yield* instanceWith([alert, catchup]);
        const outbox = yield* FactoryEvents;
        const cursors = yield* CursorStore;
        const acknowledged = (sequence: FactoryEventSequence) =>
          waitForSequence(
            cursors
              .read(listenerKey(healthy.name), FactoryEventCursor)
              .pipe(Effect.map(Option.getOrUndefined)),
            sequence,
          );
        const serve = Effect.gen(function* () {
          const supervisor = yield* PluginSupervisor;
          const source = yield* FactorySource;
          yield* Effect.forkScoped(supervisor.run);
          yield* Effect.forkScoped(source.run);
        });
        const first = Effect.gen(function* () {
          const intakes = yield* TriggerIntakes;
          yield* intakes.reconcile(factorySource, [needStream], {
            instance: ordinary,
            paused: new Set(),
          });
          yield* TestClock.adjust("1 second");
          yield* serve;
          yield* acknowledged(FactoryEventSequence.make(1));
          yield* readThrough(needStream, FactoryEventSequence.make(1));
          assert.deepStrictEqual(submitted, []);
          assert.deepStrictEqual(events, []);
          const sources = yield* TriggerSources;
          assert.deepStrictEqual(sources.owner(needStream), Option.some(factorySource));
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
          yield* readThrough(needStream, FactoryEventSequence.make(2));
          assert.deepStrictEqual(
            submitted.map(({ loop }) => loop),
            [alert.name],
          );
          const [queued] = submitted;
          assert(queued !== undefined);
          assert.strictEqual(queued.factoryDepth, 1);
          assert.strictEqual(queued.itemKey, sourceItemKey(factorySource, ["need", "offline"]));
          return queued;
        });
        const queued = yield* restart.pipe(Effect.provide(start(ordinary)), Effect.scoped);
        const listenersOnly = yield* instanceWith([]);
        yield* Effect.gen(function* () {
          needs.push(failure("transient"));
          yield* Effect.forkScoped((yield* FactorySource).run);
          yield* waitForSequence(outbox.latest, FactoryEventSequence.make(3));
          needs.pop();
          yield* TestClock.adjust("60 seconds");
          yield* waitForSequence(outbox.latest, FactoryEventSequence.make(4));
        }).pipe(Effect.provide(start(listenersOnly)), Effect.scoped);

        const resume = Effect.gen(function* () {
          yield* serve;
          const recheck = yield* TriggerCondition;
          const open = yield* recheck.recheck(queued);
          assert.strictEqual(open._tag, "Matches");
          yield* readThrough(needStream, FactoryEventSequence.make(3));
          assert.deepStrictEqual(
            submitted.map(({ loop, itemKey }) => [loop, itemKey]),
            [
              [alert.name, queued.itemKey],
              [catchup.name, sourceItemKey(factorySource, ["need", "existing"])],
              [catchup.name, queued.itemKey],
            ],
          );
          needs.pop();
          yield* TestClock.adjust("60 seconds");
          yield* acknowledged(FactoryEventSequence.make(5));
          assert.isAtLeast(attempts, 1);
          assert.isBelow(attempts, 6);
          assert.deepStrictEqual(
            events.map((event) => event._tag),
            ["NeedOpened", "NeedOpened", "NeedClosed", "NeedClosed"],
          );
          const [opened, , , ended] = events;
          assert(opened?._tag === "NeedOpened" && ended?._tag === "NeedClosed");
          assert.strictEqual(opened.id, "offline");
          assert.strictEqual(ended.id, opened.id);
          assert.strictEqual(ended.revision, opened.revision);
          const gone = yield* recheck.recheck(queued);
          assert.strictEqual(gone._tag, "NoLongerMatches");
          needs.push(failure("offline"));
          yield* TestClock.adjust("60 seconds");
          yield* acknowledged(FactoryEventSequence.make(6));
          yield* readThrough(needStream, FactoryEventSequence.make(6));
          const again = submitted.filter(({ loop }) => loop === alert.name);
          assert.strictEqual(again.length, 2);
          assert.strictEqual(again[1]?.itemKey, queued.itemKey);
          const reopened = events.at(-1);
          assert(reopened?._tag === "NeedOpened");
          assert.strictEqual(reopened.id, opened.id);
          assert.strictEqual(reopened.revision, opened.revision);
          assert.notStrictEqual(again[1]?.event.dedupKey, queued.event.dedupKey);
          assert.strictEqual((yield* recheck.recheck(queued))._tag, "NoLongerMatches");
        });
        yield* resume.pipe(Effect.provide(start(withBackfill)), Effect.scoped);
      });
      yield* run.pipe(Effect.provide(dependencies));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
