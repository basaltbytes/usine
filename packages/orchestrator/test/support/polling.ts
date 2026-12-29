import { FactoryDepth } from "@usine/core/factory-event";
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
import { latestPollAt } from "@usine/github/failure";
import { GitHubApp, GitHubRateLimitError } from "@usine/github/github-app";
import { GitHubIdentity } from "@usine/github/identity";
import { gitHubPluginName, labelNotCreatedCode } from "@usine/github/items";
import { gitHubItemKey } from "@usine/github/item";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { GitHubLabelWriter } from "@usine/github/label-writer";
import { type DeliveryPage, PluginGitHub, RepositoryDelivery } from "@usine/github/plugin";
import { canonicalRepositoryName, CommitSha, RepositoryName } from "@usine/core/repository";
import type { ItemKey } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import type { SubmissionResult } from "@usine/core/run/submission";
import {
  BaseRefHead,
  type BaseRefName,
  type ChangedItem,
  EntityTag,
  GitHubPolling,
} from "@usine/github/polling";
import type { PluginError } from "@usine/plugin";
import { Context, DateTime, Deferred, Effect, Fiber, Layer, Option, Ref, Schema } from "effect";
import { HttpClient } from "effect/http";
import {
  type IntakeResult,
  type Observation,
  RefreshHint,
  type SourceContext,
  Sources,
} from "@usine/plugin/source";
import { issueStream, pullRequestStream } from "@usine/plugin-github";
import type { GitHubSettings } from "@usine/plugin-github";
import { gitHubApproval } from "@usine/plugin-github";
import { gitHubSourceStreams } from "@usine/plugin-github";
import { appIdentityKind } from "./github-app.ts";
import { shippedStreamCatalog } from "./shipped-plugins.ts";
import { intakeLayer, sourceStateLayer } from "./intake.ts";
import { PluginCursors, PluginFailures, type SourceFailureReport } from "@usine/plugin/host";
import { candidateContext, pluginCursors, pluginFailures } from "../../src/plugins/host/host.ts";
import {
  type GitHubCycle,
  type GitHubLabelFinding,
  type GitHubPollFailure,
} from "./github-failures.ts";
import { SourceStatus } from "../../src/plugins/source/status.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { openSourceContext } from "../../src/plugins/source/context.ts";
import { TriggerIntakes } from "../../src/plugins/intake/intake.ts";
import type { WatchedInstance } from "../../src/reloads.ts";
import { gitHubPlugin } from "@usine/plugin-github";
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
  target: (id) => Effect.succeed({ kind: "item", id }),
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
  runSizes: () => Effect.succeed([]),
  resetRepository: () => Effect.succeedNone,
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
  remove: () => Effect.void,
  read: () => Effect.succeedNone,
  write: () => Effect.void,
};

/** Returns an in-memory cursor store that also exposes what each poll persisted. */
export const memoryCursorStore = () => {
  const stored = new Map<string, Schema.Json>();
  const store: CursorStore["Service"] = {
    remove: (key) =>
      Effect.sync(() => {
        stored.delete(key);
      }),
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
export const testGitHubSettings: GitHubSettings = { pollInterval: 60, webhooks: { mode: "off" } };

/**
 * What one poll cycle of the GitHub source did, as a test sees it at the plugin's boundary: what it
 * read from GitHub, what the intake did with what it observed, and the failures it reported.
 */
export interface PolledCycle extends GitHubCycle {
  /** The number of repositories that the cycle read. */
  readonly repositories: number;
  /** The number of items that GitHub reported changed in the repositories whose poll completed. */
  readonly changedItems: number;
  /** What the intake did with each loop match of the repositories whose poll completed. */
  readonly submissions: ReadonlyArray<SubmissionResult>;
  /** The number of runs that the intake revoked in the repositories whose poll completed. */
  readonly revokedRuns: number;
  /** The latest time that GitHub asked the cycle to wait for, or `None`. */
  readonly nextPollAt: Option.Option<DateTime.Utc>;
  /** The failure reports that the plugin made at the end of the cycle. */
  readonly reports: ReadonlyArray<SourceFailureReport>;
}

/**
 * The GitHub source's polling as the tests drive it, through the `github` plugin's layer: each call
 * opens the source's context over an instance, as the supervisor does.
 */
export class TestPolling extends Context.Service<
  TestPolling,
  {
    /** Runs the source over `instance` for one poll cycle of every repository. */
    readonly poll: (instance: LoadedInstance) => Effect.Effect<PolledCycle, PluginError>;
    /**
     * Asks the source to read `item` of `repository` again, or the whole repository without one,
     * after the GitHub backoff moves to `backoffUntil`. A running source reads it between cycles.
     */
    readonly hint: (
      repository: RepositoryName,
      item?: ChangedItem,
      backoffUntil?: Option.Option<DateTime.Utc>,
    ) => Effect.Effect<void>;
    /** The source's `refresh`. */
    readonly refresh: (hint: RefreshHint) => Effect.Effect<void>;
    /** Moves the instance's GitHub backoff, as a core request that meets a rate limit does. */
    readonly defer: (until: Option.Option<DateTime.Utc>) => Effect.Effect<void>;
    /** Runs the source over `instances` until interrupted. */
    readonly run: (instances: WatchedInstance) => Effect.Effect<never, PluginError>;
  }
>()("@usine/orchestrator/test/support/polling/TestPolling") {}

/** What the source did in the poll cycle that `TestPolling.poll` runs. */
interface Recording {
  /** Completes with the cycle's reports, or fails when the subscriptions can't be read. */
  readonly done: Deferred.Deferred<ReadonlyArray<SourceFailureReport>, PluginError>;
  /** The canonical names of the subscribed repositories, in order. */
  repositories: ReadonlyArray<string>;
  /** The order in which the source read each item's generation. */
  readonly fetched: Map<ItemKey, number>;
  readonly observed: Array<{ readonly observation: Observation; readonly result: IntakeResult }>;
  /** The number of changed items that GitHub reported, by canonical repository name. */
  readonly changed: Map<string, number>;
  /** The repositories whose poll completed, by canonical name. */
  readonly completed: Set<string>;
  /** The times that GitHub asked to wait for. */
  readonly waits: Array<Option.Option<DateTime.Utc>>;
}

/** Records what the source does during `TestPolling.poll`; nothing is recorded outside it. */
class CycleRecorder extends Context.Service<
  CycleRecorder,
  { readonly current: Ref.Ref<Option.Option<Recording>> }
>()("@usine/orchestrator/test/support/polling/CycleRecorder") {
  static readonly layer = Layer.effect(
    CycleRecorder,
    Effect.map(Ref.make(Option.none<Recording>()), (current) => ({ current })),
  );
}

/** Applies `update` to the recording of the poll cycle that runs, if any. */
const recordInto = (recorder: CycleRecorder["Service"], update: (recording: Recording) => void) =>
  Effect.map(Ref.get(recorder.current), Option.map(update));

const isRateLimit = Schema.is(GitHubRateLimitError);

/**
 * The host services that the `github` plugin's layer receives: the test's `PluginGitHub`,
 * `PluginCursors` and `PluginFailures`, whose calls the recorder sees, and the plugin's `settings`.
 * During `TestPolling.poll`, `PluginFailures.replace` ends the cycle: it doesn't return until the
 * source is interrupted.
 */
const recordedHost = (settings: GitHubSettings) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const recorder = yield* CycleRecorder;
      const github = yield* PluginGitHub;
      const cursors = yield* PluginCursors;
      const failures = yield* PluginFailures;
      const wait = (until: Option.Option<DateTime.Utc>) =>
        recordInto(recorder, ({ waits }) => {
          waits.push(until);
        });
      // A rate limit's retry time is a time that GitHub asked the cycle to wait for.
      const record = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.tapError(effect, (error) =>
          isRateLimit(error) ? wait(error.retryAt.pipe(Option.some)) : Effect.void,
        );
      const polling: PluginGitHub["Service"]["polling"] = {
        changes: (repository, cursor) =>
          record(github.polling.changes(repository, cursor)).pipe(
            Effect.tap((detected) =>
              recordInto(recorder, ({ changed, waits }) => {
                changed.set(
                  canonicalRepositoryName(repository),
                  detected._tag === "RepositoryChanges" ? detected.items.length : 0,
                );
                waits.push(detected.nextPollAt);
              }),
            ),
          ),
        labels: (repository, entityTag) => record(github.polling.labels(repository, entityTag)),
        itemLabels: (repository, item) => record(github.polling.itemLabels(repository, item)),
        baseRefHead: (repository, baseRefName, known) =>
          record(github.polling.baseRefHead(repository, baseRefName, known)),
        snapshot: (repository, item) => record(github.polling.snapshot(repository, item)),
        checkOpenIssues: (repository, issues) =>
          record(github.polling.checkOpenIssues(repository, issues)),
      };
      return Context.make(
        PluginGitHub,
        PluginGitHub.of({
          ...github,
          polling,
          labels: {
            create: (repository, label) => record(github.labels.create(repository, label)),
          },
          defer: (until) => wait(until).pipe(Effect.andThen(github.defer(until))),
        }),
      ).pipe(
        Context.merge(candidateContext(gitHubPlugin, settings, new Map(), refusingHttp)),
        Context.add(PluginCursors, cursors),
        Context.add(PluginFailures, {
          replace: (reports) =>
            Effect.gen(function* () {
              const replaced = yield* Effect.exit(failures.replace(reports));
              const cycle = yield* Ref.get(recorder.current);
              if (Option.isNone(cycle)) return yield* replaced;
              yield* Deferred.succeed(cycle.value.done, reports);
              return yield* Effect.never;
            }),
        }),
      );
    }),
  );

/** An HTTP client for the plugin's egress, which is empty. */
const refusingHttp = HttpClient.make(() => Effect.die("the github plugin sends no HTTP request"));

const PollFailedData = Schema.Struct({
  repository: RepositoryName,
  errorTag: Schema.String,
  message: Schema.String,
  status: Schema.NullOr(Schema.Int),
});
const LabelNotCreatedData = Schema.Struct({ ...PollFailedData.fields, label: GitHubLabelName });

/** Returns a failure's fields from its report's data, without a status that GitHub didn't send. */
const withStatus = <A extends { readonly status: number | null }>({ status, ...fields }: A) =>
  status === null ? fields : { ...fields, status };

/** Returns the cycle that `recorded` holds, whose reports are `reports`. */
const polledCycle = Effect.fn("TestPolling.polledCycle")(function* (
  recorded: Recording,
  reports: ReadonlyArray<SourceFailureReport>,
) {
  const completed = (repository: RepositoryName) =>
    recorded.completed.has(canonicalRepositoryName(repository));
  const order = ({ observation }: Recording["observed"][number]) => [
    recorded.repositories.indexOf(
      observation.repository.pipe(Option.getOrThrow, canonicalRepositoryName),
    ),
    recorded.fetched.get(observation.item) ?? Number.MAX_SAFE_INTEGER,
  ];
  const observed = recorded.observed
    .filter(({ observation }) => Option.exists(observation.repository, completed))
    .sort((left, right) => {
      const [leftRepository = 0, leftItem = 0] = order(left);
      const [rightRepository = 0, rightItem = 0] = order(right);
      return leftRepository - rightRepository || leftItem - rightItem;
    });
  const failures: Array<GitHubPollFailure> = [];
  const preflightFindings: Array<GitHubLabelFinding> = [];
  for (const report of reports) {
    if (report.code === labelNotCreatedCode) {
      const finding = yield* Schema.decodeUnknownEffect(LabelNotCreatedData)(report.data);
      preflightFindings.push(withStatus(finding));
    } else {
      const failure = yield* Schema.decodeUnknownEffect(PollFailedData)(report.data);
      failures.push(withStatus(failure));
    }
  }
  return {
    repositories: recorded.repositories.length,
    changedItems: [...recorded.changed]
      .filter(([repository]) => recorded.completed.has(repository))
      .reduce((sum, [, items]) => sum + items, 0),
    submissions: observed.flatMap(({ result }) => result.submissions),
    revokedRuns: observed.reduce((sum, { result }) => sum + result.revokedRuns, 0),
    failures,
    preflightFindings,
    nextPollAt: latestPollAt(recorded.waits),
    reports,
  } satisfies PolledCycle;
}, Effect.orDie);

/** Returns `context`, whose subscriptions and intake the recorder sees. */
const recordedContext = (context: SourceContext, recorded: Recording): SourceContext => ({
  ...context,
  subscriptions: context.subscriptions.pipe(
    Effect.tap(({ repositories }) =>
      Effect.sync(() => {
        recorded.repositories = repositories.map(({ repository }) =>
          canonicalRepositoryName(repository),
        );
      }),
    ),
    Effect.tapError((error) => Deferred.fail(recorded.done, error)),
  ),
  intake: {
    ...context.intake,
    generation: (item) =>
      Effect.suspend(() => {
        if (!recorded.fetched.has(item)) recorded.fetched.set(item, recorded.fetched.size);
        return context.intake.generation(item);
      }),
    observe: (observation) =>
      context.intake.observe(observation).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            recorded.observed.push({ observation, result });
          }),
        ),
      ),
    completed: (repository) =>
      context.intake.completed(repository).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            recorded.completed.add(canonicalRepositoryName(repository));
          }),
        ),
      ),
  },
});

/**
 * Provides `TestPolling` over the `github` plugin's layer with the plugin's `settings`. Requires
 * the plugin's host services, the intake, the loops' states and the sources' status.
 */
export const testPollingLayer = (settings: GitHubSettings = testGitHubSettings) =>
  Layer.effect(
    TestPolling,
    Effect.gen(function* () {
      const handlers = yield* Sources;
      const source = yield* Effect.fromOption(handlers.source).pipe(Effect.orDie);
      const recorder = yield* CycleRecorder;
      const intakes = yield* TriggerIntakes;
      const loops = yield* LoopControl;
      const status = yield* SourceStatus;
      const github = yield* PluginGitHub;
      const sourceHandlers = () => ({
        describe: () => Option.none(),
        factoryDepth: () => Effect.succeed(FactoryDepth.make(0)),
        labels: source.labels,
        approval: Option.some(gitHubApproval(github.kind)),
      });
      const contextOf = (instances: WatchedInstance) =>
        openSourceContext(
          { intakes, instances, loops, status },
          gitHubPluginName,
          gitHubSourceStreams,
          sourceHandlers,
        );
      const poll = Effect.fn("TestPolling.poll")(function* (instance: LoadedInstance) {
        const context = yield* contextOf(fixedInstance(instance));
        const recorded: Recording = {
          done: yield* Deferred.make<ReadonlyArray<SourceFailureReport>, PluginError>(),
          repositories: [],
          fetched: new Map(),
          observed: [],
          changed: new Map(),
          completed: new Set(),
          waits: [],
        };
        yield* Ref.set(recorder.current, Option.some(recorded));
        const reports = yield* Effect.gen(function* () {
          const running = yield* source
            .run(recordedContext(context, recorded))
            .pipe(Effect.forkScoped);
          return yield* Effect.raceFirst(Deferred.await(recorded.done), Fiber.join(running));
        }).pipe(Effect.scoped, Effect.ensuring(Ref.set(recorder.current, Option.none())));
        return yield* polledCycle(recorded, reports);
      });
      return TestPolling.of({
        poll,
        hint: (repository, item, backoffUntil = Option.none()) =>
          github.defer(backoffUntil).pipe(
            Effect.andThen(
              source.refresh(
                item === undefined
                  ? RefreshHint.Repository({ repository })
                  : RefreshHint.Item({
                      repository,
                      stream:
                        item._tag === "ChangedPullRequest"
                          ? pullRequestStream.name
                          : issueStream.name,
                      item: gitHubItemKey(repository, item.number),
                    }),
              ),
            ),
          ),
        refresh: source.refresh,
        defer: github.defer,
        run: (instances) => Effect.flatMap(contextOf(instances), source.run),
      });
    }),
  ).pipe(
    Layer.provide(gitHubPlugin.layer),
    Layer.provide(recordedHost(settings)),
    Layer.provide(CycleRecorder.layer),
  );

/**
 * The host services of the GitHub plugin over `cursorStore`, whose failures go to the sources'
 * failures, and the reports of its cycles.
 */
export const gitHubHostLayer = (cursorStore: CursorStore["Service"] = forgetfulCursorStore) =>
  gitHubHostOverStore.pipe(Layer.provide(Layer.succeed(CursorStore)(cursorStore)));

export const pollingRunEngine: RunEngine["Service"] = {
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
  submit: () => Effect.die("unused"),
  transcript: () => Effect.die("unused"),
};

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
  const runs = Layer.succeed(RunEngine)(pollingRunEngine);
  const parser = ConfigParser.layer.pipe(
    Layer.provide(expressions),
    Layer.provide(shippedStreamCatalog),
  );
  const writer = Layer.succeed(GitHubLabelWriter)(labelWriter);
  const dependencies = Layer.mergeAll(
    Layer.succeed(CycleBudgets)(cycleBudgets),
    cursors,
    expressions,
    shippedStreamCatalog,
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
