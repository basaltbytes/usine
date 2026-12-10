import { CycleGeneration } from "@usine/core/cycle-budget";
import { ConfigParser } from "@usine/config/parser";
import { CursorStore } from "@usine/engine/cursor";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { RunEngine } from "@usine/engine/engine";
import { ItemProjectionReader, ItemProjectionWriter } from "@usine/engine/item-projection";
import { LoopControl, type LoopRuntimeState } from "@usine/engine/loop-control";
import { savedSettings, TriggerCondition, TriggerRecheck } from "@usine/engine/trigger-condition";
import {
  RepositoryLabelProjectionReader,
  RepositoryLabelProjectionWriter,
} from "@usine/engine/repository-label-projection";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import type { LoadedInstance } from "@usine/config/instance";
import { GitHubApp } from "@usine/github/github-app";
import { GitHubIdentity } from "@usine/github/identity";
import { gitHubPluginName, payloadLabels } from "@usine/github/items";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { GitHubLabelWriter } from "@usine/github/label-writer";
import { type DeliveryPage, PluginGitHub, RepositoryDelivery } from "@usine/github/plugin";
import { CommitSha } from "@usine/core/repository";
import { BaseRefHead, type BaseRefName, EntityTag, GitHubPolling } from "@usine/github/polling";
import type { PluginError } from "@usine/plugin";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { PollingTriggers } from "../../src/plugins/bundled/github/polling/polling.ts";
import type { PollCycle } from "../../src/plugins/bundled/github/polling/cycle.ts";
import type { GitHubSettings } from "../../src/plugins/bundled/github/settings.ts";
import { gitHubApproval } from "../../src/plugins/bundled/github/approval.ts";
import { gitHubSourceStreams } from "../../src/plugins/bundled/github/source.ts";
import { appIdentityKind } from "./github-app.ts";
import { bundledStreamCatalog } from "../../src/plugins/bundled/bundled.ts";
import { intakeLayer, sourceStateLayer } from "./intake.ts";
import { PluginCursors, PluginFailures, PluginSettings } from "@usine/plugin/host";
import { pluginCursors, pluginFailures } from "../../src/plugins/host/host.ts";
import { SourceStatus } from "../../src/plugins/source/status.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { openSourceContext } from "../../src/plugins/source/context.ts";
import { TriggerIntakes } from "../../src/plugins/intake/intake.ts";
import type { WatchedInstance } from "../../src/reloads.ts";
import { gitHubPlugin } from "../../src/plugins/bundled/github/plugin.ts";
import { GitHubBackoff } from "../../src/github-client/backoff.ts";
import { GitHubTokenRecord } from "../../src/github-client/token.ts";
import { fixedInstance } from "./current-instance.ts";

const baseRefHeadAt = (baseRefName: BaseRefName, revision: number) =>
  BaseRefHead.make({
    baseRefName,
    sha: CommitSha.make(revision.toString(16).padStart(40, "0")),
    entityTag: Option.some(EntityTag.make(`W/"${revision}"`)),
  });

/** A `GitHubPolling.baseRefHead` whose branches never move. */
export const unmovedBaseRefHead: GitHubPolling["Service"]["baseRefHead"] = (
  _repository,
  baseRefName,
  known,
) => Effect.succeed(Option.getOrElse(known, () => baseRefHeadAt(baseRefName, 0)));

/**
 * Returns base branches whose heads all move on `move`. A `baseRefHead` read returns the known head
 * while it is current, as GitHub does with a 304, and adds the branch to `reads`.
 */
export const baseBranches = () => {
  let revision = 0;
  const reads: Array<BaseRefName> = [];
  const baseRefHead: GitHubPolling["Service"]["baseRefHead"] = (_repository, baseRefName, known) =>
    Effect.sync(() => {
      reads.push(baseRefName);
      const head = baseRefHeadAt(baseRefName, revision);
      return Option.isSome(known) && known.value.sha === head.sha ? known.value : head;
    });
  return {
    baseRefHead,
    reads,
    move: () => {
      revision += 1;
    },
  };
};

export const itemProjectionWriterLayer = Layer.succeed(ItemProjectionWriter)({
  upsert: () => Effect.succeed(true),
  markGone: () => Effect.succeed(true),
});

const noItemProjections: ItemProjectionReader["Service"] = {
  get: () => Effect.succeedNone,
  list: () => Effect.succeed([]),
  unsettled: () => Effect.succeed([]),
};

export const itemProjectionReaderLayer = Layer.succeed(ItemProjectionReader)(noItemProjections);

/** A `TriggerCondition` whose recheck always matches with the saved settings. */
export const alwaysHoldsLayer = Layer.succeed(TriggerCondition)({
  recheck: (submission) =>
    Effect.succeed(TriggerRecheck.Matches({ settings: savedSettings(submission) })),
});

export const emptyCycleBudgets: CycleBudgets["Service"] = {
  generation: () => Effect.succeed(CycleGeneration.make(0)),
  asks: Effect.succeed([]),
  answeredAskRepository: () => Effect.succeedNone,
  pendingResets: Effect.succeed([]),
  reset: () => Effect.die("unused cycle reset"),
  close: () => Effect.die("unused cycle ask closure"),
  acknowledgeReset: () => Effect.die("unused cycle reset acknowledgement"),
  markResetsSeen: () => Effect.void,
};

export const noCycleBudgets = Layer.succeed(CycleBudgets)(emptyCycleBudgets);

export const repositoryLabelProjectionWriterLayer = Layer.succeed(RepositoryLabelProjectionWriter)({
  replace: () => Effect.succeed(true),
});

const noRepositoryLabelProjections: RepositoryLabelProjectionReader["Service"] = {
  get: () => Effect.succeedNone,
};

export const repositoryLabelProjectionReaderLayer = Layer.succeed(RepositoryLabelProjectionReader)(
  noRepositoryLabelProjections,
);

const forgetfulCursorStore: CursorStore["Service"] = {
  read: () => Effect.succeedNone,
  write: () => Effect.void,
};

/** Returns an in-memory cursor store that also exposes what each poll persisted. */
export const memoryCursorStore = () => {
  const stored = new Map<string, Schema.Json>();
  const store: CursorStore["Service"] = {
    read: (key, schema) =>
      Effect.gen(function* () {
        const value = stored.get(key);
        if (value === undefined) return Option.none();
        return yield* Schema.decodeUnknownEffect(schema)(value).pipe(Effect.asSome, Effect.orDie);
      }),
    write: (key, schema, value) =>
      Schema.encodeEffect(schema)(value).pipe(
        Effect.orDie,
        Effect.map((encoded) => {
          stored.set(key, encoded);
        }),
      ),
  };
  return { store, stored };
};

const inertGitHubLabelWriter: GitHubLabelWriter["Service"] = {
  create: () => Effect.die("no labels are declared by the polling fixture"),
};

export const inertGitHubLabelWriterLayer = Layer.succeed(GitHubLabelWriter)(inertGitHubLabelWriter);

/**
 * The `github` host service over the test's GitHub services: `GitHubPolling`, and when the test
 * provides them, `GitHubLabelWriter`, `GitHubItemWriter` and `GitHubApp`, whose deliveries all
 * name `deliveryRepository`. It lends every repository, and its backoff is `GitHubBackoff`.
 */
export const testPluginGitHubLayer = Layer.effect(
  PluginGitHub,
  Effect.gen(function* () {
    const polling = yield* GitHubPolling;
    const backoff = yield* GitHubBackoff;
    const identity = yield* Effect.serviceOption(GitHubIdentity);
    const labelWriter = yield* Effect.serviceOption(GitHubLabelWriter);
    const labels = Option.getOrElse(labelWriter, () => inertGitHubLabelWriter);
    const items = yield* Effect.serviceOption(GitHubItemWriter);
    const app = yield* Effect.serviceOption(GitHubApp);
    return PluginGitHub.of({
      kind: Option.match(identity, { onNone: () => "app" as const, onSome: ({ kind }) => kind }),
      polling,
      labels,
      items: {
        updateLabels: (...args) =>
          Option.match(items, {
            onNone: () => Effect.die("the polling fixture writes no item labels"),
            onSome: (writer) => writer.updateLabels(...args),
          }),
      },
      app: Option.map(app, (service) => ({
        deliveries: (after) =>
          Effect.gen(function* () {
            const read = yield* service.deliveries(after);
            const covered = yield* service.projectAccess([]);
            const names = new Map(
              covered.flatMap((project) =>
                project._tag === "CoveredProject"
                  ? [[project.repositoryId, project.repository] as const]
                  : [],
              ),
            );
            let newest = after;
            for (const delivery of read) {
              if (Option.isNone(newest) || BigInt(delivery.id) > BigInt(newest.value)) {
                newest = Option.some(delivery.id);
              }
            }
            return {
              deliveries: read.flatMap((delivery) =>
                delivery.event === "ping"
                  ? []
                  : Option.toArray(
                      Option.flatMap(delivery.repositoryId, (id) =>
                        Option.fromUndefinedOr(names.get(id)),
                      ),
                    ).map((repository) =>
                      RepositoryDelivery.make({
                        id: delivery.id,
                        event: delivery.event,
                        repository,
                      }),
                    ),
              ),
              newest,
            } satisfies DeliveryPage;
          }),
        configureWebhook: service.configureWebhook,
      })),
      rest: () => Effect.die("the polling fixture sends no REST request"),
      awaitBackoff: backoff.awaitBackoff,
      defer: backoff.defer,
    });
  }),
);

export const loopControlLayer = (states: ReadonlyArray<LoopRuntimeState> = []) =>
  Layer.succeed(LoopControl)({
    awaitUnpaused: () => Effect.die("polling waits for no unpause"),
    isPaused: (loop) => Effect.succeed(states.some((state) => state.loop === loop && state.paused)),
    pause: () => Effect.die("unused"),
    states: Effect.succeed(states),
    unpause: () => Effect.die("unused"),
  });

/** The GitHub plugin's cursors over the `CursorStore` of the test. */
export const gitHubCursorsOverStore = Layer.effect(
  PluginCursors,
  Effect.map(CursorStore, (store) => pluginCursors(gitHubPluginName, store)),
);

/**
 * The host services of the GitHub plugin over the `CursorStore` of the test, whose failures go to
 * the sources' failures, the reports of its cycles, and the sources' status reports.
 */
export const gitHubHostOverStore = Layer.mergeAll(
  gitHubCursorsOverStore,
  Layer.effect(
    PluginFailures,
    Effect.map(SourceFailures, (store) => pluginFailures(gitHubPlugin, store)),
  ).pipe(Layer.provide(sourceStateLayer)),
  testPluginGitHubLayer,
  SourceStatus.layer,
).pipe(Layer.provideMerge(Layer.merge(GitHubBackoff.layer, GitHubTokenRecord.layer)));

/** The settings of the `github` plugin in the polling tests: 60 seconds, without webhooks. */
export const testGitHubSettings: GitHubSettings = { pollInterval: 60, webhooks: "off" };

/**
 * The GitHub source's polling as the tests drive it: each call opens the source's context over an
 * instance, as the supervisor does.
 */
export class TestPolling extends Context.Service<
  TestPolling,
  {
    /** Polls every repository of `instance` once. */
    readonly poll: (instance: LoadedInstance) => Effect.Effect<PollCycle, PluginError>;
    readonly hint: PollingTriggers["Service"]["hint"];
    /** Runs the source's polling over `instances` until interrupted. */
    readonly run: (instances: WatchedInstance) => Effect.Effect<never>;
  }
>()("@usine/orchestrator/test/support/polling/TestPolling") {}

/**
 * Provides `TestPolling` with the GitHub plugin's `settings`. Requires the plugin's host services,
 * the intake, the loops' states and the sources' status.
 */
export const testPollingLayer = (settings: GitHubSettings = testGitHubSettings) =>
  Layer.effect(
    TestPolling,
    Effect.gen(function* () {
      const polling = yield* PollingTriggers;
      const intakes = yield* TriggerIntakes;
      const loops = yield* LoopControl;
      const status = yield* SourceStatus;
      const github = yield* PluginGitHub;
      const handlers = () => ({
        labels: Option.some(payloadLabels),
        approval: Option.some(gitHubApproval(github.kind)),
      });
      const contextOf = (instances: WatchedInstance) =>
        openSourceContext(
          { intakes, instances, loops, status },
          gitHubPluginName,
          gitHubSourceStreams,
          handlers,
        );
      return TestPolling.of({
        poll: (instance) => Effect.flatMap(contextOf(fixedInstance(instance)), polling.poll),
        hint: polling.hint,
        run: (instances) => Effect.flatMap(contextOf(instances), polling.run),
      });
    }),
  ).pipe(
    Layer.provideMerge(PollingTriggers.layer),
    Layer.provide(Layer.succeed(PluginSettings<GitHubSettings>(), settings)),
  );

/**
 * The host services of the GitHub plugin over `cursorStore`, whose failures go to the sources'
 * failures, and the reports of its cycles.
 */
export const gitHubHostLayer = (cursorStore: CursorStore["Service"] = forgetfulCursorStore) =>
  gitHubHostOverStore.pipe(Layer.provide(Layer.succeed(CursorStore)(cursorStore)));

export const pollingTestLayer = (
  github: GitHubPolling["Service"],
  states: ReadonlyArray<LoopRuntimeState> = [],
  labelWriter: GitHubLabelWriter["Service"] = inertGitHubLabelWriter,
  labelProjections: RepositoryLabelProjectionReader["Service"] = noRepositoryLabelProjections,
  cursorStore: CursorStore["Service"] = forgetfulCursorStore,
  cycleBudgets: CycleBudgets["Service"] = emptyCycleBudgets,
  itemProjections: ItemProjectionReader["Service"] = noItemProjections,
) => {
  const cursors = Layer.succeed(CursorStore)(cursorStore);
  const expressions = Layer.succeed(ExpressionEngine)({
    relatedStringLiterals: () => Effect.die("unused"),
    checkBoolean: () => Effect.die("unused"),
    checkInteger: () => Effect.die("unused"),
    evaluateInteger: () => Effect.die("unused"),
    checkScalar: () => Effect.die("unused"),
    evaluateBoolean: () => Effect.die("unused"),
    evaluateBooleanEach: () => Effect.die("unused"),
    evaluateScalar: () => Effect.die("unused"),
  });
  const runs = Layer.succeed(RunEngine)({
    awaitingCi: Effect.succeed([]),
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
    cancelUpgrade: Effect.void,
    upgradeDrain: Effect.succeedNone,
    capacityWaits: Effect.succeed([]),
    retry: () => Effect.die("unused"),
    runAgain: () => Effect.die("unused"),
    revoke: () => Effect.die("unused"),
    submit: () => Effect.die("unused"),
    transcript: () => Effect.die("unused"),
  });
  const parser = ConfigParser.layer.pipe(
    Layer.provide(expressions),
    Layer.provide(bundledStreamCatalog),
  );
  const writer = Layer.succeed(GitHubLabelWriter)(labelWriter);
  const dependencies = Layer.mergeAll(
    Layer.succeed(CycleBudgets)(cycleBudgets),
    cursors,
    expressions,
    bundledStreamCatalog,
    itemProjectionWriterLayer,
    Layer.succeed(ItemProjectionReader)(itemProjections),
    repositoryLabelProjectionWriterLayer,
    Layer.succeed(RepositoryLabelProjectionReader)(labelProjections),
    writer,
    parser,
    runs,
    loopControlLayer(states),
    Layer.succeed(GitHubPolling, github),
    appIdentityKind,
  );
  return testPollingLayer().pipe(
    Layer.provide(intakeLayer),
    Layer.provide(gitHubHostLayer(cursorStore)),
    Layer.provide(dependencies),
  );
};
