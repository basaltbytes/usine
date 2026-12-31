import { FactoryEvents } from "@usine/engine/factory-events";
import { CursorStore } from "@usine/engine/cursor";
import { FactoryDepth } from "@usine/core/factory-event";
import { rawItemRef } from "@usine/core/item";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { InvalidItemLabelsError } from "@usine/core/label";
import type { PluginName, SourceFailure, StreamName } from "@usine/core/plugin";
import { GitHubPolling } from "@usine/github/polling";
import type { TriggerSource } from "@usine/plugin/source";
import { Effect, Layer, Option, Stream } from "effect";
import { itemProjectionReaderLayer, TestPolling, memoryCursorStore } from "./polling.ts";
import { GitHubBackoff } from "../../src/github-client/backoff.ts";
import { GitHubTokenRecord, type TokenUnavailability } from "../../src/github-client/token.ts";
import { RunningSources, TriggerSources } from "../../src/plugins/supervisor.ts";
import { gitHubApproval } from "@usine/plugin-github";
import { gitHubCurrent } from "@usine/plugin-github";
import { gitHubPullRequest, payloadLabels as gitHubLabels } from "@usine/github/items";
import { gitHubSourceStreams } from "@usine/plugin-github";
import type { AnyPlugin } from "../../src/plugins/registry.ts";
import { bundledRegistry } from "./registry.ts";
import { sourceStateLayer } from "./intake.ts";
import { celWithStreams } from "./streams.ts";
import { type GitHubCycle, gitHubCycleReports } from "./github-failures.ts";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import type { SourceFailureReport } from "@usine/plugin/host";
import { pluginFailures } from "../../src/plugins/host/host.ts";
import { type PluginSourceFailure, SourceFailures } from "../../src/plugins/source/failures.ts";
import { SourceStatus } from "../../src/plugins/source/status.ts";
import { noApprovalNotes } from "../../src/approval.ts";
import { CORE_SOURCE } from "../../src/ci/reconciler.ts";

/** What the stubbed reports of the core about GitHub return. */
export interface SourceReports {
  /** The record of the personal identity's GitHub token. */
  readonly token?: Effect.Effect<Option.Option<TokenUnavailability>> | undefined;
}

/**
 * Provides the record of the GitHub token that `token` returns, the instance's GitHub backoff, and
 * the sources' status reports, kept in memory.
 */
export const sourceReportsLayer = ({ token }: SourceReports = {}) =>
  Layer.mergeAll(
    GitHubBackoff.layer,
    Layer.succeed(GitHubTokenRecord)({
      current: token ?? Effect.succeedNone,
      unavailable: () => Effect.void,
      available: Effect.void,
    }),
    SourceStatus.layer,
  );

/** What the stubbed source failures return beside the bundled plugins' cycles. */
export interface CycleFailures {
  /** The failures of the GitHub plugin's last poll cycle, or `None` before its first cycle. */
  readonly poll?: Effect.Effect<Option.Option<GitHubCycle>>;
  /** The reports of the schedule plugin's last cycle, or `None` before its first cycle. */
  readonly schedule?: Effect.Effect<Option.Option<ReadonlyArray<SourceFailureReport>>>;
  /** The failures of other plugins, after those of the cycles. */
  readonly failures?: Effect.Effect<ReadonlyArray<PluginSourceFailure>> | undefined;
  /** Whether the core's CI reconcile has reported its failures; by default it has. */
  readonly ci?: Effect.Effect<boolean> | undefined;
}

/**
 * Provides the source failures that the GitHub and schedule plugins report at the end of the
 * cycles that `poll` and `schedule` return, then `failures`, read again at each `current`; a
 * plugin has reported once its cycle is `Some`. Only `current` and `reported` are implemented.
 */
export const cycleFailuresLayer = ({ poll, schedule, failures: others, ci }: CycleFailures = {}) =>
  Layer.succeed(SourceFailures)({
    preflight: () => Effect.void,
    replace: () => Effect.die("unused"),
    report: () => Effect.die("unused"),
    clear: () => Effect.die("unused"),
    reported: Effect.gen(function* () {
      const pollCycle = yield* poll ?? Effect.succeedNone;
      const scheduleCycle = yield* schedule ?? Effect.succeedNone;
      const ciReported = yield* ci ?? Effect.succeed(true);
      return new Set([
        ...(Option.isSome(pollCycle) ? [gitHubPlugin.name] : []),
        ...(Option.isSome(scheduleCycle) ? [schedulePlugin.name] : []),
        ...(ciReported ? [CORE_SOURCE] : []),
      ]);
    }),
    current: Effect.gen(function* () {
      const reported = new Map<PluginName, ReadonlyArray<SourceFailure>>();
      const store: SourceFailures["Service"] = {
        preflight: () => Effect.void,
        replace: (plugin, failures) => Effect.sync(() => void reported.set(plugin, failures)),
        report: () => Effect.die("unused"),
        clear: () => Effect.die("unused"),
        current: Effect.die("unused"),
        reported: Effect.die("unused"),
      };
      const pollCycle = yield* poll ?? Effect.succeedNone;
      if (Option.isSome(pollCycle))
        yield* pluginFailures(gitHubPlugin, store).replace(gitHubCycleReports(pollCycle.value));
      const scheduleCycle = yield* schedule ?? Effect.succeedNone;
      if (Option.isSome(scheduleCycle))
        yield* pluginFailures(schedulePlugin, store).replace(scheduleCycle.value);
      return [
        ...[...reported].flatMap(([plugin, failures]) =>
          failures.map((failure) => ({ plugin, failure })),
        ),
        ...(yield* others ?? Effect.succeed([])),
      ];
    }).pipe(Effect.orDie),
  });

const isGitHubStream = (stream: StreamName) => gitHubSourceStreams.some((name) => name === stream);

const sourcesWith = (
  refresh: TriggerSources["Service"]["refreshStream"],
): TriggerSources["Service"] => ({
  describe: () => Option.none(),
  pullRequest: (_source, stream, payload) => gitHubPullRequest(stream, payload),
  owner: () => Option.none(),
  refresh: () => Effect.die("unused"),
  refreshStream: refresh,
  delivered: () => Effect.die("unused"),
  current: () => Effect.die("unused"),
  labels: (stream, payload) =>
    isGitHubStream(stream)
      ? gitHubLabels(stream, payload)
      : Effect.fail(
          InvalidItemLabelsError.make({ message: `The items of ${stream} have no labels` }),
        ),
  approval: (loop, policy, payload) =>
    isGitHubStream(loop.stream)
      ? gitHubApproval("app")(loop, policy, payload)
      : noApprovalNotes(policy),
  handlers: () => ({
    describe: () => Option.none(),
    factoryDepth: () => Effect.succeed(FactoryDepth.make(0)),
    labels: Option.none(),
    approval: Option.none(),
  }),
  takesDeliveries: () => Effect.succeedNone,
  attached: Effect.succeed(new Set()),
  attachedChanges: Stream.make(new Set<PluginName>()),
  attachRevision: Effect.succeed(0),
});

/**
 * Provides sources whose `refreshStream` runs `refresh`, and whose `labels`, `approval`, and
 * `pullRequest` are the GitHub source's for the GitHub streams, with an App identity, and no source attached; every
 * other call is a test bug.
 */
export const refreshingSourcesLayer = (
  refresh: TriggerSources["Service"]["refreshStream"] = () => Effect.void,
) => Layer.succeed(TriggerSources)(sourcesWith(refresh));

/** Provides the sources of `refreshingSourcesLayer` with a `refreshStream` that does nothing. */
export const bundledSourcesLayer = refreshingSourcesLayer();

/**
 * Provides sources whose `refreshStream` runs the `refresh` of the test's GitHub source, which
 * fetches a hinted item of the hinted stream now.
 */
export const pollingSourcesLayer = Layer.effect(
  TriggerSources,
  Effect.map(TestPolling, (polling) => sourcesWith((_stream, hint) => polling.refresh(hint))),
);

export const emptyOutbox = Layer.succeed(FactoryEvents)({
  latest: Effect.succeed(0),
  after: () => Effect.succeed([]),
  current: () => Effect.succeedNone,
  prune: () => Effect.void,
  unwatch: Effect.void,
  reconcile: () => Effect.void,
  sweep: Effect.void,
});

/** A running plugin's source, as the supervisor attaches it. */
export interface AttachedSource {
  readonly plugin: AnyPlugin;
  readonly source: TriggerSource;
}

/**
 * Provides `TriggerSources` over the registry of `plugins`, with each of `attached` running as the
 * supervisor would have started it, and the sources' failures and status reports in memory, which
 * it also provides. The registry's catalog isn't provided.
 */
export const attachedSourcesLayer = (
  plugins: ReadonlyArray<AnyPlugin>,
  attached: ReadonlyArray<AttachedSource>,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const { attach } = yield* RunningSources;
      for (const { plugin, source } of attached) {
        yield* attach({
          plugin,
          source: Option.some(source),
          operations: new Map(),
          preflight: Option.none(),
        });
      }
    }),
  ).pipe(
    Layer.provideMerge(TriggerSources.layer),
    Layer.provide(
      Layer.mergeAll(
        bundledRegistry(plugins),
        emptyOutbox,
        Layer.sync(CursorStore, () => memoryCursorStore().store),
      ),
    ),
    Layer.provideMerge(sourceStateLayer),
    Layer.orDie,
  );

/**
 * The GitHub source's handlers, with `current` reading items from `github` and approval notes for
 * `identity`; its run never ends and its refresh does nothing.
 */
export const gitHubTestSource = (
  github: GitHubPolling["Service"],
  identity: GitHubIdentityKind = "app",
): AttachedSource => ({
  plugin: gitHubPlugin,
  source: {
    streams: gitHubSourceStreams,
    describe: (key, stream) => rawItemRef(key, undefined, stream),
    run: () => Effect.never,
    current: Option.some(gitHubCurrent(github)),
    labels: Option.some(gitHubLabels),
    approval: Option.some(gitHubApproval(identity)),
    pullRequest: gitHubPullRequest,
    refresh: () => Effect.void,
    delivered: Option.none(),
  },
});

/**
 * Provides `TriggerSources` with the bundled plugins, where the GitHub source reads items from the
 * test's `GitHubPolling`.
 */
export const gitHubSourcesLayer = Layer.unwrap(
  Effect.gen(function* () {
    const github = yield* GitHubPolling;
    return attachedSourcesLayer([gitHubPlugin, schedulePlugin], [gitHubTestSource(github)]);
  }),
);

/**
 * Provides `celWithStreams` and sources that read the GitHub streams' labels and approval notes
 * with the GitHub source's handlers, which a Run's position and a Task's lanes read.
 */
export const celWithSources = Layer.merge(celWithStreams, bundledSourcesLayer);

export const schedulerTestLayer = Layer.merge(celWithSources, itemProjectionReaderLayer);
