import { WorkflowRerun, WorkflowRunId } from "@usine/core/ci";
import { jsonKey } from "@usine/core/json-key";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { sqliteConfigurationLayer } from "@usine/config/sqlite";
import { BoardMove, CreateIssue } from "@usine/api/board";
import { supervisorCalls } from "./conversation/events/calls.ts";
import type { WriteRequest } from "../src/operator/operations/declarations.ts";
import { NeedView } from "@usine/api/needs";
import { RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import { dispatchMatches } from "../src/conversation/events/dispatch.ts";
import { posting } from "../src/conversation/posting.ts";
import { SupervisorReady } from "../src/conversation/model.ts";
import { OperatorConfiguration } from "../src/operator/configuration/configuration.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { permissionRequestFact } from "./support/can.ts";
import { administratorPermissions, GitHubUserId, PermissionGrant } from "@usine/core/access";
import { OperatorLogin } from "@usine/core/operator";
import { TurnMember, PostedWithSession, cancelTurn } from "@usine/core/conversation";
import { gitHubPlugin, pullRequestStream } from "@usine/plugin-github";
import { SupervisorEvents } from "../src/conversation/events/events.ts";
import { sqlitePermissionStoreLayer } from "../src/conversation/permissions/sqlite.ts";
import { ConversationStore } from "../src/conversation/store.ts";
import { sqliteConversationStoreLayer } from "../src/conversation/sqlite/store.ts";
import { sqliteEventJournalLayer } from "../src/conversation/sqlite/events.ts";
import { assert, it } from "@effect/vitest";
import { ReadyOverview } from "@usine/api/overview";
import { AgentFailureView } from "@usine/api/run";
import {
  Configuration,
  ConfigurationStore,
  RuleSaver,
  commit,
  configurationDiff,
  configurationEntities,
} from "@usine/config/configuration";
import { InstancePath } from "@usine/config/file";
import { Settings, UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { ConfigParser } from "@usine/config/parser";
import { CycleBudgetAsk, CycleGeneration } from "@usine/core/cycle-budget";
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
import { SourceFailure, type StreamName } from "@usine/core/plugin";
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
import { attentionKey, partitionNeeds } from "../src/operator/attention.ts";
import {
  CycleBudgetFact,
  RunFailureFact,
  SourceFailureFact,
  WorkerPausedFact,
  type NeedFact,
} from "../src/operator/needs/fact.ts";
import { OverviewReader } from "../src/operator/overview/overview.ts";
import { PluginSettingsSource } from "../src/plugins/host/host.ts";
import { HostServices } from "../src/plugins/host/services.ts";
import { TriggerIntakes } from "../src/plugins/intake/intake.ts";
import { type AnyPlugin, PluginRegistry } from "../src/plugins/registry.ts";
import { PluginSettingsChecks } from "../src/plugins/settings-check/settings-check.ts";
import { PluginSupervisor, TriggerSources } from "../src/plugins/supervisor.ts";
import { triggerConditionLayer } from "../src/trigger-condition.ts";
import { repository, instanceWith, testPlugin } from "./plugins/support.ts";
import { fixedInstance, fixedInstanceLayer } from "./support/current-instance.ts";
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

it.effect(
  "a rule alone subscribes to new project failures and queues one unread turn as its saver",
  () =>
    Effect.gen(function* () {
      const needs = [failure("baseline")];
      const { dependencies, submitted } = yield* setup([gitHubPlugin], needs);
      let grants: ReadonlyArray<PermissionGrant> = administratorPermissions;
      const saver = {
        member: TurnMember.make({
          id: GitHubUserId.make(42),
          login: OperatorLogin.make("operator"),
        }),
        credential: PostedWithSession.make({}),
      };
      const services = SupervisorEvents.layer((actor) =>
        Effect.succeed(actor.member.id === saver.member.id ? grants : []),
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            sqliteConfigurationLayer,
            sqliteEventJournalLayer,
            sqliteConversationStoreLayer,
          ),
        ),
      );
      const run = Effect.gen(function* () {
        const settings = yield* ConfigurationStore;
        const events = yield* SupervisorEvents;
        const conversations = yield* ConversationStore;
        const parser = yield* ConfigParser;
        const empty = yield* instanceWith([]);
        const instance = (paused: boolean) =>
          parser
            .parseUsineYaml(
              InstancePath.make("usine.yaml"),
              `
version: 2
repos: [{name: acme/demo}, {name: other/repo}]
projects:
  - {id: demo, name: Demo, repositories: [acme/demo]}
  - {id: other, name: Other, repositories: [other/repo]}
rules:
  - name: failures
    scope: {_tag: Project, project: demo}
    paused: ${paused}
    trigger: {on: usine.need, if: 'kind == "RunFailureNeed" || kind == "PermissionRequestNeed" || kind == "SourceFailureNeed" || kind == "WorkerPausedNeed"'}
    instruction: Explain this failure.
  - name: selected-needs
    scope: {_tag: Instance}
    selector: {repos: [acme/demo]}
    paused: ${paused}
    trigger: {on: usine.need, if: 'kind == "WorkerPausedNeed" || kind == "CycleBudgetNeed"'}
    instruction: Check this repository need.
  - name: issues
    scope: {_tag: Instance}
    paused: ${paused}
    trigger: {on: github.issue, if: 'true'}
    instruction: Check this issue.
  - name: workers
    scope: {_tag: Instance}
    paused: ${paused}
    trigger: {on: usine.need, if: 'kind == "WorkerPausedNeed" || kind == "PermissionRequestNeed"'}
    instruction: Check this worker.
  - name: ready
    scope: {_tag: Instance}
    selector: {repos: [acme/demo]}
    paused: ${paused}
    trigger: {on: github.pr, if: 'item.labels.nodes.exists(label, label.name == "ready-to-merge")'}
    instruction: Check this pull request.
    max_cycles: 2
`,
            )
            .pipe(Effect.map((config) => LoadedInstance.make({ ...empty, config })));
        const paused = yield* instance(true);
        const resumed = yield* instance(false);
        const metadata = { actor: Option.some(saver.member.login), message: Option.none() };
        const created = yield* settings.commit({
          ...metadata,
          expected: Configuration.empty.number,
          changes: configurationDiff([], configurationEntities(paused)),
        });
        const beforeResume = yield* events.active(paused.config);
        assert.deepStrictEqual(beforeResume, []);
        yield* settings
          .commit({
            ...metadata,
            expected: created.number,
            changes: configurationDiff(
              configurationEntities(paused),
              configurationEntities(resumed),
            ),
          })
          .pipe(Effect.provideService(RuleSaver, saver));
        const active = yield* events.active(resumed.config);
        assert.strictEqual(active.length, 5);
        const { postEvent } = yield* posting(
          conversations,
          fixedInstance(resumed),
          Effect.succeed(SupervisorReady.make({})),
        );
        const dispatch = (cap = 10) =>
          dispatchMatches(events.journal, active, Option.some(cap), postEvent).pipe(
            Effect.map((queued) => queued.map(({ conversation }) => conversation)),
          );
        const watch = Effect.gen(function* () {
          yield* Effect.forkScoped((yield* FactorySource).run);
          yield* readThrough(needStream, FactoryEventSequence.make(1));
          const baseline = yield* dispatch();
          assert.deepStrictEqual(baseline, []);
          needs.push(failure("broken"));
          yield* TestClock.adjust("60 seconds");
          yield* readThrough(needStream, FactoryEventSequence.make(2));
          const [conversation] = yield* dispatch();
          assert(conversation !== undefined);
          assert.strictEqual(Option.getOrNull(conversation.anchor)?.reference, "broken");
          assert.strictEqual(Option.getOrNull(conversation.anchor)?.kind, "run");
          assert.deepStrictEqual(conversation.scope, paused.config.rules[0]?.scope);
          const saverUnread = yield* conversations.unreadCount(saver.member.id, () => true);
          assert.strictEqual(saverUnread, 1);
          const readerUnread = yield* conversations.unreadCount(GitHubUserId.make(43), () => true);
          assert.strictEqual(readerUnread, 1);
          const [first] = yield* conversations.open;
          assert.deepStrictEqual(first?.member, saver.member);
          assert.deepStrictEqual(submitted, []);
          const intakes = yield* TriggerIntakes;
          const sources = yield* TriggerSources;
          const intake = Effect.fn("Test.intake")(function* (
            plugin: typeof factorySource,
            stream: StreamName,
          ) {
            const subscribed = yield* intakes.reconcile(plugin, [stream], {
              instance: resumed,
              paused: new Set(),
            });
            return intakes.make(plugin, sources.handlers(plugin), subscribed);
          });
          const factory = yield* intake(factorySource, needStream);
          const now = yield* DateTime.now;
          const observation = {
            stream: needStream,
            repository: Option.none(),
            item: sourceItemKey(factorySource, ["need", "other"]),
            changedAt: Option.some(now),
            settledAt: Option.none(),
            ordinal: 1,
            cycleGeneration: CycleGeneration.make(0),
            revision: Option.none(),
            loops: Option.none(),
            revokeScope: "all",
          } as const;
          const observeNeed = Effect.fn("Test.observeNeed")(function* (
            fact: NeedFact,
            fingerprint = fact.id,
          ) {
            const [entry] = partitionNeeds([fact], [], []).needsYou;
            assert(entry !== undefined);
            const need = yield* Schema.encodeEffect(NeedView)(entry);
            const changedAt = yield* DateTime.now;
            yield* factory.observe({
              ...observation,
              changedAt: Option.some(changedAt),
              fingerprint: [fingerprint],
              item: sourceItemKey(factorySource, ["need", fact.id]),
              payload: { kind: entry._tag, need, run: "runId" in entry ? entry.runId : null },
            });
          });
          const [untargeted] = partitionNeeds([failure("untargeted")], [], []).needsYou;
          assert(untargeted !== undefined);
          const need = yield* Schema.encodeEffect(NeedView)(untargeted);
          yield* factory.observe({
            ...observation,
            loops: Option.some([LoopName.make("build")]),
            fingerprint: ["another-loop"],
            payload: { kind: untargeted._tag, need },
          });
          yield* factory.observe({
            ...observation,
            fingerprint: ["wrong-kind"],
            payload: { kind: "WorkerPausedNeed", need },
          });
          const routed = yield* events.journal.pending;
          assert.isFalse(routed);
          const other = RepositoryName.make("other/repo");
          yield* observeNeed(RunFailureFact.make({ ...failure("other"), repository: other }));
          yield* observeNeed(permissionRequestFact);
          const worker = WorkerName.make("builder");
          const pausedWorker = WorkerPausedFact.make({ id: "worker", worker });
          const source = SourceFailureFact.make({
            id: "source",
            source: gitHubPluginName,
            failure: SourceFailure.make({
              key: "poll",
              code: "github.failed",
              data: {},
              severity: "warning",
              title: "Poll failed",
              message: "",
              repository: Option.some(repository),
              loop: Option.none(),
              repairs: [],
              cause: Option.none(),
            }),
          });
          assert(first !== undefined);
          const begin = yield* supervisorCalls(conversation, first, gitHubItemKey(repository, 9));
          const move = yield* Schema.decodeEffect(BoardMove)({
            repository,
            item: 8,
            toLane: "Ready",
          });
          const ask = (id: string) =>
            Schema.decodeEffect(CycleBudgetAsk)({
              id,
              repository,
              itemKey: gitHubItemKey(repository, 10),
              loop: "build",
              limit: 1,
              counts: [{ loop: "build", admitted: 1, completed: 1 }],
            });
          const budget = (ask: CycleBudgetAsk) =>
            CycleBudgetFact.make({
              id: ask.id,
              ask,
              itemLabel: "acme/demo#10",
              itemUrl: null,
            });
          const previous = yield* ask("previous");
          const dismissed = failure("dismissed");
          const restored = failure("restored");
          const calls: ReadonlyArray<WriteRequest> = [
            { operation: "dismissNeed", input: attentionKey(dismissed) },
            { operation: "undoDismissNeed", input: attentionKey(restored) },
            {
              operation: "rerunWorkflow",
              input: WorkflowRerun.make({
                repository,
                workflowRunId: WorkflowRunId.make(42),
                failedOnly: true,
              }),
            },
            { operation: "resetCycleBudget", input: previous.id },
            { operation: "retry", input: RunId.make("retry") },
            { operation: "moveBoardItem", input: move },
            { operation: "applyCiLabels", input: RunId.make("ci") },
            { operation: "runWorkerPreflight", input: worker },
            { operation: "runPluginPreflight", input: gitHubPluginName },
          ];
          for (const write of calls) {
            const finish = yield* begin(write);
            yield* finish();
          }
          const rerun = yield* begin({ operation: "runAgain", input: RunId.make("original") });
          yield* observeNeed(failure("opened"));
          const resolving = yield* dispatch();
          assert.deepStrictEqual(resolving, []);
          const pending = yield* events.journal.pending;
          assert.isTrue(pending);
          yield* rerun(jsonKey({ _tag: "Claimed", eventId: "again", runId: "opened" }));
          const blocked = yield* begin(
            { operation: "runAgain", input: RunId.make("blocked") },
            "again-blocked",
          );
          const opened = yield* ask("new-ask");
          yield* blocked(jsonKey({ _tag: "CycleBlocked", eventId: "blocked", ask: opened }));
          const issue = yield* begin({
            operation: "createIssue",
            input: yield* Schema.decodeEffect(CreateIssue)({
              project: "demo",
              repository,
              title: "Failure",
              body: "Investigate",
            }),
          });
          const issues = yield* intake(gitHubPluginName, issueStreamName);
          const item = gitHubItemKey(repository, 11);
          yield* issues.observe({
            ...observation,
            stream: issueStreamName,
            repository: Option.some(repository),
            item,
            payload: {},
            fingerprint: ["created"],
          });
          const creating = yield* dispatch();
          assert.isEmpty(creating);
          const deferred = yield* events.journal.pending;
          assert.isTrue(deferred);
          yield* issue(
            jsonKey({ repository, number: 11, url: "https://github.com/acme/demo/issues/11" }),
          );
          yield* events.journal.observedNeeds(DateTime.subtract(now, { milliseconds: 1 }), []);
          yield* TestClock.adjust("1 second");
          yield* observeNeed(dismissed);
          yield* observeNeed(restored);
          yield* observeNeed(budget(previous));
          yield* observeNeed(budget(opened));
          yield* observeNeed(pausedWorker);
          yield* observeNeed(source, "during-preflight");
          const duringRetry = yield* DateTime.now;
          yield* events.journal.observedNeeds(duringRetry, [RunId.make("retry")]);
          yield* TestClock.adjust("1 second");
          yield* observeNeed(failure("retry"));
          const github = yield* intake(gitHubPluginName, pullRequestStream.name);
          const pr = (
            label: string,
            hash: string,
            repo = repository,
            at = now,
            number = 7,
            head = "a".repeat(40),
            state = "SUCCESS",
          ) =>
            github.observe({
              ...observation,
              stream: pullRequestStream.name,
              item: gitHubItemKey(repo, number),
              repository: Option.some(repo),
              changedAt: Option.some(at),
              payload: {
                labels: { nodes: [{ name: label }] },
                headRefOid: head,
                statusCheckRollup: { state },
              },
              fingerprint: [hash],
            });
          const checkingAt = yield* DateTime.now;
          yield* pr(
            "ready-to-merge",
            "checking",
            repository,
            checkingAt,
            12,
            "a".repeat(40),
            "PENDING",
          );
          yield* TestClock.adjust("1 second");
          const rerunAt = yield* DateTime.now;
          yield* pr("ready-to-merge", "rerun", repository, rerunAt, 12);
          const afterGrant = yield* dispatch();
          assert.isEmpty(afterGrant, "A granted workflow rerun must not trigger another turn");
          yield* pr("ready-to-merge", "moved", repository, now, 8);
          yield* pr("ready-to-merge", "ci", repository, now, 9);
          yield* pr("ready-to-merge", "outside-selector", other);
          yield* pr("ready-to-merge", "before-resume", repository, DateTime.makeUnsafe(-1));
          yield* pr("ready-for-review", "review");
          yield* pr("agent-review-findings", "findings");
          const unmatched = yield* dispatch();
          assert.deepStrictEqual(unmatched, []);
          const drained = yield* events.journal.pending;
          assert.isFalse(drained);
          yield* pr("ready-to-merge", "one");
          yield* pr("ready-to-merge", "one");
          const [ready] = yield* dispatch();
          assert(ready !== undefined);
          yield* pr("ready-to-merge", "two");
          yield* pr("ready-to-merge", "three");
          const busy = yield* dispatch();
          assert.deepStrictEqual(busy, []);
          const open = (yield* conversations.open).find((turn) => turn.conversation === ready.id);
          assert(open !== undefined);
          yield* conversations.transition(
            open,
            cancelTurn(open, now, saver.member.login, Option.none()),
          );
          const coalesced = yield* dispatch();
          assert.deepStrictEqual(coalesced, [ready]);
          const history = yield* conversations.get(ready.id);
          const message = Option.getOrNull(history)?.messages.at(-1);
          assert(message?.role === "member");
          assert.include(String(message.body), "2 matches");
          assert.include(String(message.body), "Check this pull request.");
          const charged = yield* events.journal.count;
          assert.strictEqual(charged, 3);
          const waiting = yield* events.journal.pending;
          assert.strictEqual(waiting, false);
          yield* pr("ready-to-merge", "four");
          const exhausted = yield* dispatch();
          assert.deepStrictEqual(exhausted, []);
          const afterExhaustion = yield* events.journal.pending;
          assert.strictEqual(afterExhaustion, false);
          yield* observeNeed(failure("cap"));
          const beforeCap = yield* events.journal.pending;
          assert.strictEqual(beforeCap, true);
          const capped = yield* dispatch(3);
          assert.deepStrictEqual(capped, []);
          const afterCap = yield* events.journal.pending;
          assert.strictEqual(afterCap, false);
          yield* observeNeed(failure("pause"));
          const beforePause = yield* events.journal.pending;
          assert.strictEqual(beforePause, true);
          const skipped = yield* dispatchMatches(
            events.journal,
            beforeResume,
            Option.none(),
            postEvent,
          );
          assert.deepStrictEqual(skipped, []);
          const afterResume = yield* dispatch();
          assert.deepStrictEqual(afterResume, []);
          const queued = yield* conversations.open;
          assert.lengthOf(queued, 2);
          const view = yield* OperatorConfiguration;
          const enabled = yield* view.view(resumed);
          assert.strictEqual(enabled.supervisorEventTurnsToday, 3);
          assert.isTrue(enabled.rules.every((rule) => rule.active));
          needs.push(RunFailureFact.make({ ...failure("outside"), repository: other }));
          yield* TestClock.adjust("60 seconds");
          yield* readThrough(needStream, FactoryEventSequence.make(3));
          yield* TestClock.adjust("1 second");
          yield* observeNeed(pausedWorker, "next-snapshot");
          const workerMatches = yield* events.journal.matches;
          assert.deepStrictEqual(
            workerMatches.map(({ value }) => value.rule),
            ["workers"],
          );
          yield* observeNeed(source, "next-snapshot");
          const later = yield* DateTime.now;
          yield* pr("ready-to-merge", "later", repository, later, 8);
          const independent = yield* dispatch();
          assert.lengthOf(independent, 3);
          assert.deepStrictEqual(
            independent.map(({ scope }) => scope._tag),
            ["Instance", "Project", "Instance"],
          );
          yield* observeNeed(failure("retry"), "member-retry");
          yield* observeNeed(budget(opened), "updated-ask");
          const laterMatches = yield* dispatch();
          assert.deepStrictEqual<ReadonlyArray<string | undefined>>(
            laterMatches.map(({ anchor }) => Option.getOrNull(anchor)?.kind),
            ["run", "item"],
          );
          yield* pr("ready-to-merge", "new-head", repository, later, 13, "b".repeat(40));
          const newHead = yield* dispatch();
          assert.lengthOf(newHead, 1, "The rerun must not suppress checks on another head");
          yield* pr("ready-to-merge", "after-rerun", repository, later, 12);
          const afterRerun = yield* dispatch();
          assert.lengthOf(afterRerun, 1, "The rerun must not suppress a later PR update");
          grants = [PermissionGrant.make({ permission: "operate", scope: conversation.scope })];
          const cannotRead = yield* events.active(resumed.config);
          assert.deepStrictEqual(cannotRead, []);
          grants = [PermissionGrant.make({ permission: "read", scope: conversation.scope })];
          const inactive = yield* events.active(resumed.config);
          assert.deepStrictEqual(inactive, []);
          const unavailable = yield* view.view(resumed);
          assert.isTrue(unavailable.rules.every((rule) => !rule.active));
        });
        yield* watch.pipe(
          Effect.provide(
            Layer.merge(
              start(resumed),
              OperatorConfiguration.layer.pipe(Layer.provide(WorkerStatus.idle)),
            ),
          ),
          Effect.scoped,
        );
      });
      yield* run.pipe(
        Effect.provide(
          sqlitePermissionStoreLayer.pipe(
            Layer.provideMerge(services),
            Layer.provideMerge(dependencies),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
