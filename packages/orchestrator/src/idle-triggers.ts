import { RunNotFoundError } from "@usine/engine/engine";
import { Effect, Layer, Option } from "effect";
import { CiMonitor } from "./ci.ts";
import { GitHubRequestBackoff } from "./plugins/bundled/github/backoff.ts";
import { GitHubPollReports } from "./plugins/bundled/github/reports.ts";
import { ScheduleReports } from "./plugins/bundled/schedule/reports.ts";
import { TriggerSources } from "./plugins/supervisor.ts";

/**
 * No running plugin and a CI monitor without CI waits, for an instance that still needs setup:
 * no source reads its tool, so the operator's views find no poll or schedule cycle.
 */
export const idleTriggersLayer = Layer.mergeAll(
  Layer.succeed(CiMonitor)({
    reconcile: () => Effect.succeed({ outcomes: [], failures: [], nextPollAt: Option.none() }),
    applyLabelsAfterGreen: (runId) => Effect.fail(RunNotFoundError.make({ runId })),
  }),
  TriggerSources.empty,
  GitHubPollReports.layer,
  GitHubRequestBackoff.layer,
  ScheduleReports.layer,
);
