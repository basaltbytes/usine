import { GitHubItemKey } from "@usine/core/item";
import type { PluginName, SourceFailure } from "@usine/core/plugin";
import { ChangedIssue, ChangedPullRequest } from "@usine/github/polling";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { PollingTriggers } from "../../src/plugins/bundled/github/polling/polling.ts";
import { pullRequestStream } from "../../src/plugins/bundled/github/streams.ts";
import type { PollCycle } from "../../src/plugins/bundled/github/polling/cycle.ts";
import { GitHubRequestBackoff } from "../../src/plugins/bundled/github/backoff.ts";
import { GitHubPollReports } from "../../src/plugins/bundled/github/reports.ts";
import { ScheduleReports } from "../../src/plugins/bundled/schedule/reports.ts";
import type { ScheduleCycle } from "../../src/plugins/bundled/schedule/triggers.ts";
import { TriggerSources } from "../../src/plugins/supervisor.ts";
import { pollCycleReports } from "../../src/plugins/bundled/github/failures.ts";
import { gitHubPlugin } from "../../src/plugins/bundled/github/plugin.ts";
import { scheduleCycleReports } from "../../src/plugins/bundled/schedule/failures.ts";
import { schedulePlugin } from "../../src/plugins/bundled/schedule/plugin.ts";
import { pluginFailures } from "../../src/plugins/host.ts";
import { type PluginSourceFailure, SourceFailures } from "../../src/plugins/source-failures.ts";

/** What the stubbed reports of the bundled sources return. */
export interface SourceReports {
  readonly poll?: Effect.Effect<Option.Option<PollCycle>>;
  readonly lastHint?: Effect.Effect<Option.Option<DateTime.Utc>>;
  readonly schedule?: Effect.Effect<Option.Option<ScheduleCycle>>;
}

/** Provides reports of the GitHub and schedule sources that return `reports`, `None` by default. */
export const sourceReportsLayer = ({ poll, lastHint, schedule }: SourceReports = {}) =>
  Layer.mergeAll(
    GitHubRequestBackoff.layer,
    Layer.succeed(GitHubPollReports)({
      latest: poll ?? Effect.succeedNone,
      lastHint: lastHint ?? Effect.succeedNone,
      completed: () => Effect.void,
      hinted: () => Effect.void,
    }),
    Layer.succeed(ScheduleReports)({
      latest: schedule ?? Effect.succeedNone,
      completed: () => Effect.void,
    }),
  );

/** What the stubbed source failures return beside the bundled plugins' cycles. */
export interface CycleFailures extends SourceReports {
  /** The failures of other plugins, after those of the cycles. */
  readonly failures?: Effect.Effect<ReadonlyArray<PluginSourceFailure>> | undefined;
}

/**
 * Provides the source failures that the GitHub and schedule plugins report at the end of the
 * cycles that `poll` and `schedule` return, then `failures`, read again at each `current`. Only
 * `current` is implemented.
 */
export const cycleFailuresLayer = ({ poll, schedule, failures: others }: CycleFailures = {}) =>
  Layer.succeed(SourceFailures)({
    replace: () => Effect.die("unused"),
    report: () => Effect.die("unused"),
    clear: () => Effect.die("unused"),
    current: Effect.gen(function* () {
      const reported = new Map<PluginName, ReadonlyArray<SourceFailure>>();
      const store: SourceFailures["Service"] = {
        replace: (plugin, failures) => Effect.sync(() => void reported.set(plugin, failures)),
        report: () => Effect.die("unused"),
        clear: () => Effect.die("unused"),
        current: Effect.die("unused"),
      };
      const pollCycle = yield* poll ?? Effect.succeedNone;
      if (Option.isSome(pollCycle))
        yield* pluginFailures(gitHubPlugin, store).replace(pollCycleReports(pollCycle.value));
      const scheduleCycle = yield* schedule ?? Effect.succeedNone;
      if (Option.isSome(scheduleCycle))
        yield* pluginFailures(schedulePlugin, store).replace(
          scheduleCycleReports(scheduleCycle.value),
        );
      return [
        ...[...reported].flatMap(([plugin, failures]) =>
          failures.map((failure) => ({ plugin, failure })),
        ),
        ...(yield* others ?? Effect.succeed([])),
      ];
    }).pipe(Effect.orDie),
  });

const sourcesWith = (
  refresh: TriggerSources["Service"]["refreshStream"],
): TriggerSources["Service"] => ({
  owner: () => Option.none(),
  refresh: () => Effect.die("unused"),
  refreshStream: refresh,
  signal: () => Effect.void,
  current: () => Effect.die("unused"),
  labels: () => Effect.die("unused"),
  handlers: () => ({ labels: Option.none(), approval: Option.none() }),
});

/** Provides sources whose `refreshStream` runs `refresh`; every other call is a test bug. */
export const refreshingSourcesLayer = (
  refresh: TriggerSources["Service"]["refreshStream"] = () => Effect.void,
) => Layer.succeed(TriggerSources)(sourcesWith(refresh));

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
