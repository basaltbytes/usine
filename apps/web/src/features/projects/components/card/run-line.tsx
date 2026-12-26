import { CiWaitLine } from "~/components/runs/ci";
import { machineWaitLine, reconnectingLine, runStateName } from "~/lib/runs/strings";
import type { RunSummaryView } from "@usine/api/run";
import { StateMark } from "~/components/status-badge";
import { useNow } from "~/hooks/use-now";
import { runLineSince } from "~/lib/projects/card";
import { elapsedLabel } from "~/lib/strings";
import { runLineTimeTitle } from "~/features/projects/strings";
import { TextTooltip } from "~/components/text-tooltip";

type RunLineProps = { readonly run: RunSummaryView };

export const RunLine = ({ run }: RunLineProps) => {
  const now = useNow(30_000);
  const since = runLineSince(run);
  return (
    <>
      <p className="flex min-w-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground">
        <StateMark state={run.state._tag} className="mr-0.5 ml-0.75" />
        <span className="truncate text-foreground">{run.loop}</span>
        {run.state._tag !== "AwaitingCi" && (
          <span className="shrink-0">{runStateName(run.state)}</span>
        )}
        {since !== null && (
          <TextTooltip text={runLineTimeTitle(run.state, since)}>
            <time className="shrink-0 font-mono tabular-nums" dateTime={since}>
              {elapsedLabel(since, now)}
            </time>
          </TextTooltip>
        )}
        <span className="ml-auto truncate pl-2">{run.agent}</span>
      </p>
      {run.ciWait !== null && (
        <p className="text-xs">
          <CiWaitLine run={run} />
        </p>
      )}
      {run.machineWait !== null && (
        <p className="text-xs break-words text-muted-foreground">
          {machineWaitLine(run.machineWait)}
        </p>
      )}
      {run.reconnecting !== null && (
        <p className="text-xs wrap-anywhere text-muted-foreground">
          {reconnectingLine(run.reconnecting)}
        </p>
      )}
    </>
  );
};
