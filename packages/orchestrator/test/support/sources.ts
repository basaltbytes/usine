import { GitHubItemKey } from "@usine/core/item";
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
