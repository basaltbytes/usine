import { DateTime, Match, Option } from "effect";
import { SourceFailureReport } from "@usine/plugin/host";
import { agentMissing, cronFailed, tickFailed } from "./messages.ts";
import type { ScheduleCycle } from "./triggers.ts";

/** Returns the failure reports of a schedule cycle, one per failed loop or tick. */
export const scheduleCycleReports = (cycle: ScheduleCycle): ReadonlyArray<SourceFailureReport> =>
  cycle.failures.map((failure) =>
    Match.valueTags(failure, {
      ScheduleAgentFailure: ({ loop, agent, message }) =>
        SourceFailureReport.make({
          key: `agent:${loop}`,
          code: agentMissing.code,
          data: { loop, agent, message },
          severity: "error",
          repository: Option.none(),
          loop: Option.some(loop),
          repairs: [],
          cause: Option.none(),
        }),
      ScheduleCronFailure: ({ loop, cron, tz, message }) =>
        SourceFailureReport.make({
          key: `cron:${loop}`,
          code: cronFailed.code,
          data: { loop, cron, tz, message },
          severity: "error",
          repository: Option.none(),
          loop: Option.some(loop),
          repairs: [],
          cause: Option.none(),
        }),
      ScheduleTickFailure: ({ loop, repository, scheduledAt, errorTag, message }) =>
        SourceFailureReport.make({
          key: `tick:${loop}:${repository}`,
          code: tickFailed.code,
          data: {
            loop,
            repository,
            scheduledAt: DateTime.formatIso(scheduledAt),
            errorTag,
            message,
          },
          severity: "error",
          repository: Option.some(repository),
          loop: Option.some(loop),
          repairs: [],
          cause: Option.none(),
        }),
    }),
  );
