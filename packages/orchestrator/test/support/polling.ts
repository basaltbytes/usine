import { idleCiMonitor } from "./ci.ts";
import type { CiMonitor } from "../../src/ci/ci.ts";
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
import { GitHubLabelWriter } from "@usine/github/label-writer";
import { CommitSha } from "@usine/core/repository";
import { BaseRefHead, type BaseRefName, EntityTag, GitHubPolling } from "@usine/github/polling";
import { Effect, Layer, Option, Schema } from "effect";
import { LabelReconciler } from "../../src/label-reconciler.ts";
import { PollingTriggers } from "../../src/plugins/bundled/github/polling/polling.ts";
import { appIdentityKind } from "./github-app.ts";
import { bundledStreamCatalog } from "../../src/plugins/bundled/bundled.ts";
import { intakeLayer, sourceStateLayer } from "./intake.ts";
import { PluginCursors, PluginFailures } from "@usine/plugin/host";
import { pluginCursors, pluginFailures } from "../../src/plugins/host/host.ts";
import { SourceStatus } from "../../src/plugins/source/status.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { gitHubPlugin } from "../../src/plugins/bundled/github/plugin.ts";
import { GitHubBackoff } from "../../src/github-client/backoff.ts";
import { GitHubTokenRecord } from "../../src/github-client/token.ts";
import { GitHubPollReports } from "../../src/plugins/bundled/github/reports.ts";
import { gitHubPluginName } from "../../src/plugins/bundled/github/source.ts";
import { schedulePlugin } from "../../src/plugins/bundled/schedule/plugin.ts";
import { ScheduleReports } from "../../src/plugins/bundled/schedule/reports.ts";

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

export const inertLabelReconcilerLayer = LabelReconciler.layer.pipe(
  Layer.provide(inertGitHubLabelWriterLayer),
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
  GitHubPollReports.layer,
  GitHubBackoff.layer,
  GitHubTokenRecord.layer,
  SourceStatus.layer,
);

/**
 * The host services of the GitHub plugin over `cursorStore`, whose failures go to the sources'
 * failures, and the reports of its cycles.
 */
export const gitHubHostLayer = (cursorStore: CursorStore["Service"] = forgetfulCursorStore) =>
  gitHubHostOverStore.pipe(Layer.provide(Layer.succeed(CursorStore)(cursorStore)));

/** The host services of the schedule plugin, whose failures go to the sources' failures, and its reports. */
export const scheduleHostLayer = Layer.mergeAll(
  Layer.effect(
    PluginFailures,
    Effect.map(SourceFailures, (store) => pluginFailures(schedulePlugin, store)),
  ).pipe(Layer.provide(sourceStateLayer)),
  ScheduleReports.layer,
);

export const pollingTestLayer = (
  github: GitHubPolling["Service"],
  states: ReadonlyArray<LoopRuntimeState> = [],
  labelWriter: GitHubLabelWriter["Service"] = inertGitHubLabelWriter,
  labelProjections: RepositoryLabelProjectionReader["Service"] = noRepositoryLabelProjections,
  cursorStore: CursorStore["Service"] = forgetfulCursorStore,
  cycleBudgets: CycleBudgets["Service"] = emptyCycleBudgets,
  itemProjections: ItemProjectionReader["Service"] = noItemProjections,
  ciMonitor: Layer.Layer<CiMonitor> = idleCiMonitor,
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
  const reconciler = LabelReconciler.layer.pipe(Layer.provide(writer));
  const dependencies = Layer.mergeAll(
    Layer.succeed(CycleBudgets)(cycleBudgets),
    cursors,
    expressions,
    bundledStreamCatalog,
    itemProjectionWriterLayer,
    Layer.succeed(ItemProjectionReader)(itemProjections),
    repositoryLabelProjectionWriterLayer,
    Layer.succeed(RepositoryLabelProjectionReader)(labelProjections),
    reconciler,
    parser,
    runs,
    loopControlLayer(states),
    Layer.succeed(GitHubPolling, github),
    appIdentityKind,
  );
  return PollingTriggers.layer.pipe(
    Layer.provide(intakeLayer),
    Layer.provide(gitHubHostLayer(cursorStore)),
    Layer.provide(ciMonitor),
    Layer.provide(dependencies),
  );
};
