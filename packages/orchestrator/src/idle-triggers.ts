import { RunNotFoundError } from "@usine/engine/engine";
import { Effect, Layer, Option } from "effect";
import { CiMonitor } from "./ci/ci.ts";
import { GitHubBackoff } from "./github-client/backoff.ts";
import { GitHubTokenRecord } from "./github-client/token.ts";
import { GitHubPollReports } from "./plugins/bundled/github/reports.ts";
import { ScheduleReports } from "./plugins/bundled/schedule/reports.ts";
import { SourceStatus } from "./plugins/source/status.ts";
import { TriggerSources } from "./plugins/supervisor.ts";

/**
 * No running plugin and a CI monitor without CI waits, for an instance that still needs setup:
 * no source reads its tool and no request is sent to GitHub, so the operator's views find no poll
 * or schedule cycle, no status report and no failure of the GitHub token.
 */
export const idleTriggersLayer = Layer.mergeAll(
  Layer.succeed(CiMonitor)({
    reconcile: () => Effect.succeed({ outcomes: [], failures: [], nextPollAt: Option.none() }),
    applyLabelsAfterGreen: (runId) => Effect.fail(RunNotFoundError.make({ runId })),
  }),
  TriggerSources.empty,
  SourceStatus.layer,
  GitHubPollReports.layer,
  GitHubBackoff.layer,
  GitHubTokenRecord.idle,
  ScheduleReports.layer,
);
