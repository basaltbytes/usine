import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { GitHubItemKey } from "@usine/core/item";
import { InvalidItemLabelsError } from "@usine/core/label";
import type { PluginName, SourceFailure, StreamName } from "@usine/core/plugin";
import { ChangedIssue, ChangedPullRequest, GitHubPolling } from "@usine/github/polling";
import type { TriggerSource } from "@usine/plugin/source";
import { DateTime, Effect, Layer, Option, Schema, Stream } from "effect";
import { PollingTriggers } from "../../src/plugins/bundled/github/polling/polling.ts";
import { pullRequestStream } from "../../src/plugins/bundled/github/streams.ts";
import type { PollCycle } from "../../src/plugins/bundled/github/polling/cycle.ts";
import { GitHubBackoff } from "../../src/github-client/backoff.ts";
import { GitHubTokenRecord, type TokenUnavailability } from "../../src/github-client/token.ts";
import { GitHubPollReports } from "../../src/plugins/bundled/github/reports.ts";
import { RunningSources, TriggerSources } from "../../src/plugins/supervisor.ts";
import { gitHubApproval } from "../../src/plugins/bundled/github/approval.ts";
import { gitHubCurrent } from "../../src/plugins/bundled/github/current.ts";
import { gitHubLabels } from "../../src/plugins/bundled/github/labels.ts";
import { gitHubSourceStreams } from "../../src/plugins/bundled/github/source.ts";
import { HostServices } from "../../src/plugins/host/services.ts";
import { type AnyPlugin, PluginRegistry } from "../../src/plugins/registry.ts";
import { sourceStateLayer } from "./intake.ts";
import { celWithStreams } from "./streams.ts";
import { pollCycleReports } from "../../src/plugins/bundled/github/failures.ts";
import { gitHubPlugin } from "../../src/plugins/bundled/github/plugin.ts";
import { schedulePlugin } from "@usine/plugin-schedule";
import type { SourceFailureReport } from "@usine/plugin/host";
import { pluginFailures } from "../../src/plugins/host/host.ts";
import { type PluginSourceFailure, SourceFailures } from "../../src/plugins/source/failures.ts";
import { SourceStatus } from "../../src/plugins/source/status.ts";

/** What the stubbed reports of the bundled GitHub source return. */
export interface SourceReports {
  readonly poll?: Effect.Effect<Option.Option<PollCycle>>;
  /** The record of the personal identity's GitHub token. */
  readonly token?: Effect.Effect<Option.Option<TokenUnavailability>> | undefined;
}

/**
 * Provides reports of the GitHub source that return `reports`, `None` by default, the record of
 * the GitHub token that `token` returns, and the sources' status reports, kept in memory.
 */
export const sourceReportsLayer = ({ poll, token }: SourceReports = {}) =>
  Layer.mergeAll(
    GitHubBackoff.layer,
    Layer.succeed(GitHubTokenRecord)({
      current: token ?? Effect.succeedNone,
      unavailable: () => Effect.void,
      available: Effect.void,
    }),
    SourceStatus.layer,
    Layer.succeed(GitHubPollReports)({
      latest: poll ?? Effect.succeedNone,
      completed: () => Effect.void,
    }),
  );

/** What the stubbed source failures return beside the bundled plugins' cycles. */
export interface CycleFailures extends SourceReports {
  /** The reports of the schedule plugin's last cycle, or `None` before its first cycle. */
  readonly schedule?: Effect.Effect<Option.Option<ReadonlyArray<SourceFailureReport>>>;
  /** The failures of other plugins, after those of the cycles. */
  readonly failures?: Effect.Effect<ReadonlyArray<PluginSourceFailure>> | undefined;
}

/**
 * Provides the source failures that the GitHub and schedule plugins report at the end of the
 * cycles that `poll` and `schedule` return, then `failures`, read again at each `current`; a
 * plugin has reported once its cycle is `Some`. Only `current` and `reported` are implemented.
 */
export const cycleFailuresLayer = ({ poll, schedule, failures: others }: CycleFailures = {}) =>
  Layer.succeed(SourceFailures)({
    replace: () => Effect.die("unused"),
    report: () => Effect.die("unused"),
    clear: () => Effect.die("unused"),
    reported: Effect.gen(function* () {
      const pollCycle = yield* poll ?? Effect.succeedNone;
      const scheduleCycle = yield* schedule ?? Effect.succeedNone;
      return new Set([
        ...(Option.isSome(pollCycle) ? [gitHubPlugin.name] : []),
        ...(Option.isSome(scheduleCycle) ? [schedulePlugin.name] : []),
      ]);
    }),
    current: Effect.gen(function* () {
      const reported = new Map<PluginName, ReadonlyArray<SourceFailure>>();
      const store: SourceFailures["Service"] = {
        replace: (plugin, failures) => Effect.sync(() => void reported.set(plugin, failures)),
        report: () => Effect.die("unused"),
        clear: () => Effect.die("unused"),
        current: Effect.die("unused"),
        reported: Effect.die("unused"),
      };
      const pollCycle = yield* poll ?? Effect.succeedNone;
      if (Option.isSome(pollCycle))
        yield* pluginFailures(gitHubPlugin, store).replace(pollCycleReports(pollCycle.value));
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
  attached: ReadonlySet<PluginName> = new Set(),
): TriggerSources["Service"] => ({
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
      : { required: Option.none(), notes: [] },
  handlers: () => ({ labels: Option.none(), approval: Option.none() }),
  attached: Effect.succeed(attached),
  attachedChanges: Stream.make(attached),
});

/**
 * Provides sources whose `refreshStream` runs `refresh`, and whose `labels` and `approval` are the
 * GitHub source's for the GitHub streams, with an App identity, with the sources of `attached`
 * running; every other call is a test bug.
 */
export const refreshingSourcesLayer = (
  refresh: TriggerSources["Service"]["refreshStream"] = () => Effect.void,
  attached: ReadonlySet<PluginName> = new Set(),
) => Layer.succeed(TriggerSources)(sourcesWith(refresh, attached));

/** Provides the sources of `refreshingSourcesLayer` with a `refreshStream` that does nothing. */
export const bundledSourcesLayer = refreshingSourcesLayer();

const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/**
 * Provides sources whose `refreshStream` hints the test's `PollingTriggers`, as the GitHub source's
 * `refresh` does: an item hint fetches the issue or pull request of the hinted stream now.
 */
export const pollingSourcesLayer = Layer.effect(
  TriggerSources,
  Effect.gen(function* () {
    const polling = yield* PollingTriggers;
    const refreshStream: TriggerSources["Service"]["refreshStream"] = (stream, hint) =>
      Effect.gen(function* () {
        if (hint._tag === "Repository") return yield* polling.hint(hint.repository);
        const key = decodeItemKey(hint.item);
        if (Option.isNone(key)) return yield* polling.hint(hint.repository);
        const changed = { number: key.value[2], updatedAt: yield* DateTime.now };
        yield* polling.hint(
          hint.repository,
          stream === pullRequestStream.name
            ? ChangedPullRequest.make(changed)
            : ChangedIssue.make(changed),
        );
      });
    return sourcesWith(refreshStream);
  }),
);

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
        yield* attach({ plugin, source: Option.some(source), operations: new Map() });
      }
    }),
  ).pipe(
    Layer.provideMerge(TriggerSources.layer),
    Layer.provide(PluginRegistry.layer(plugins).pipe(Layer.provide(HostServices.none))),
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
    run: () => Effect.never,
    current: Option.some(gitHubCurrent(github)),
    labels: Option.some(gitHubLabels),
    approval: Option.some(gitHubApproval(identity)),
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
