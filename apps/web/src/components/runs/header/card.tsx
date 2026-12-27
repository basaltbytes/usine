import type { RunDurationView } from "@usine/api/run";
import type { RunId } from "@usine/core/run";
import type { ReactNode } from "react";
import { HarnessMark } from "~/components/harness-mark";
import { CopyRunId } from "~/components/runs/copy-run-id";
import { Elapsed } from "~/components/runs/header/state";
import type { RunHeaderFacts } from "~/lib/runs/header";
import { pausedSuffix, runFact } from "~/lib/runs/strings";
import { dayTimeLabel, shortDurationLabel } from "~/lib/strings";

type CardRowProps = { readonly name: string; readonly children: ReactNode };

const CardRow = ({ name, children }: CardRowProps) =>
  children === null ? null : (
    <>
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="flex min-w-0 items-center justify-end gap-1.5 text-right wrap-anywhere">
        {children}
      </dd>
    </>
  );

type TotalTimeProps = { readonly duration: RunDurationView };

/** Renders the time of all attempts; those without a recorded end make it a lower bound. */
const TotalTime = ({ duration: { endedMillis, runningSince, unmeasured } }: TotalTimeProps) => (
  <span className="tabular-nums">
    {unmeasured > 0 && "at least "}
    {runningSince === null ? (
      shortDurationLabel(endedMillis)
    ) : (
      <Elapsed time={{ startedAt: runningSince, endedAt: null }} extra={endedMillis} />
    )}
  </span>
);

type StateCardProps = {
  readonly id: RunId;
  readonly facts: RunHeaderFacts;
  readonly openedAt: string;
  readonly duration: RunDurationView;
};

/** Renders the card of a run's state: every fact by name. A fact that the run lacks has no row. */
export const StateCard = ({ id, facts, openedAt, duration }: StateCardProps) => {
  const { attempts, brain, startedAt } = facts;
  return (
    <>
      {facts.note !== null && <p className="pb-2.5 text-xs wrap-anywhere">{facts.note}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1.5 text-xs tabular-nums">
        {facts.schedule === null ? (
          <CardRow name={runFact.loop}>
            {`${facts.loop}${facts.loopPaused ? pausedSuffix : ""}`}
          </CardRow>
        ) : (
          <CardRow name={runFact.schedule}>{facts.schedule}</CardRow>
        )}
        <CardRow name={runFact.agent}>
          <HarnessMark harness={brain.harness} />
          {facts.agent}
        </CardRow>
        <CardRow name={runFact.model}>{`${brain.model} ${brain.effort}`}</CardRow>
        <CardRow name={runFact.worker}>{facts.worker}</CardRow>
        <CardRow name={startedAt === null ? runFact.opened : runFact.started}>
          {dayTimeLabel(startedAt ?? openedAt)}
        </CardRow>
        <CardRow name={attempts > 1 ? runFact.totalTime : runFact.time}>
          {attempts === 0 ? null : <TotalTime duration={duration} />}
        </CardRow>
        <CardRow name={runFact.tokens}>
          {facts.tokens === null ? null : (
            <span>
              {facts.tokens}{" "}
              {facts.cost !== null && <span className="text-muted-foreground">{facts.cost}</span>}
            </span>
          )}
        </CardRow>
        <CardRow name={runFact.run}>
          <CopyRunId id={id} />
        </CardRow>
      </dl>
    </>
  );
};
