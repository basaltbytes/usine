import { namesOf } from "~/lib/runs/running";
import { approvalAskLine, upgradeWaitLine } from "~/lib/runs/strings";
import { WarningIcon } from "@phosphor-icons/react";
import type { NavigationView } from "@usine/api/overview";
import type { RunningAttemptView, WorkerView } from "@usine/api/desk";
import { Option } from "effect";
import { FillCell } from "~/components/fill-cell";
import { ItemHeading } from "~/components/item/heading";
import { useOverview } from "~/components/item/identity";
import { SourceItem } from "~/components/item/source";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { UsineMark } from "~/components/usine-mark";
import { agoLabel, dayTimeLabel, timestampLabel } from "~/lib/strings";
import { nothingRunning, warningLine } from "~/features/overview/strings";
import { EmptyLine, RunPageLink, RunRow } from "~/components/overview/section";
import { TextTooltip } from "~/components/text-tooltip";
import { useReconnection } from "~/hooks/runs/reconnection";

/** Formats `instant` as a time when it is today, otherwise as a day and time. */
const startLabel = (instant: string, now: number): string => {
  const start = new Date(instant);
  return start.toDateString() === new Date(now).toDateString()
    ? timestampLabel(instant).slice(11)
    : dayTimeLabel(instant);
};

/** Marks the Loop of an Attempt in flight, in the Loop column or, below `md`, the second line. */
const RunningMark = () => (
  <UsineMark running className="mr-2 inline-block size-3 align-middle text-run-active" />
);

type RunningRowProps = {
  readonly running: RunningAttemptView;
  readonly overview: NavigationView | undefined;
  readonly now: number;
};

const RunningRow = ({ running, overview, now }: RunningRowProps) => {
  const { run, attempt, lastActivityAt, warnings } = running;
  const { item, source } = namesOf(overview, run.itemKey, running.item, running.source);
  const reconnection = useReconnection(run);
  const ask = approvalAskLine(run.approvalDecision);
  return (
    <RunRow run={run}>
      <FillCell size="roomy" className="whitespace-normal align-top">
        <RunPageLink run={run} title={item?.title ?? source?.label}>
          {item !== null ? (
            <ItemHeading
              variant="row"
              item={Option.some(item)}
              title={item.title}
              linked={false}
              tooltip={false}
            />
          ) : source !== null ? (
            <span className="block truncate text-sm font-medium">
              <SourceItem item={source} linked={false} />
            </span>
          ) : (
            <span className="block truncate text-sm font-medium">
              Run <span className="font-mono text-xs">{run.id.slice(0, 8)}</span>
            </span>
          )}
        </RunPageLink>
        {reconnection !== null && (
          <p role="status" className="mt-0.5 text-xs text-muted-foreground">
            {reconnection}
          </p>
        )}
        {ask !== null && (
          <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere">{ask}</p>
        )}
        <p className="mt-0.5 truncate text-xs text-muted-foreground lg:hidden">
          <span className="md:hidden">
            <RunningMark />
            {run.loop}, {run.agent} on {attempt.worker}
          </span>
          <span className="max-md:hidden">
            {run.agent} on {attempt.worker}
          </span>
        </p>
        {warnings.map((warning) => (
          <p
            key={warning._tag === "WorkerSilent" ? warning.worker : `${warning.agent}`}
            className="mt-1 flex items-start gap-1.5 text-xs text-warning"
          >
            <WarningIcon aria-hidden="true" weight="fill" className="mt-0.5 size-3 shrink-0" />
            <span>
              {warningLine(warning)}
              {warning._tag === "ProviderRetrying" && (
                <span className="block text-warning/80 wrap-anywhere">{warning.message}</span>
              )}
            </span>
          </p>
        ))}
      </FillCell>
      <TableCell size="roomy" className="max-md:hidden align-top">
        <RunningMark />
        {run.loop}
      </TableCell>
      <TableCell size="roomy" className="max-lg:hidden align-top">
        {run.agent}
      </TableCell>
      <TableCell size="roomy" className="max-lg:hidden align-top">
        {attempt.worker}
      </TableCell>
      <TableCell size="roomy" className="max-sm:hidden align-top">
        <TextTooltip text={timestampLabel(attempt.startedAt)}>
          <time dateTime={attempt.startedAt} className="font-mono text-xs tabular-nums">
            {startLabel(attempt.startedAt, now)}
          </time>
        </TextTooltip>
      </TableCell>
      <TableCell size="roomy" className="text-right align-top">
        {lastActivityAt === null ? (
          <span className="text-xs text-muted-foreground">None yet</span>
        ) : (
          <TextTooltip text={timestampLabel(lastActivityAt)}>
            <time dateTime={lastActivityAt} className="text-xs text-muted-foreground tabular-nums">
              {agoLabel(lastActivityAt, now)}
            </time>
          </TextTooltip>
        )}
      </TableCell>
    </RunRow>
  );
};

type RunningNowProps = {
  readonly running: ReadonlyArray<RunningAttemptView>;
  readonly workers: ReadonlyArray<WorkerView>;
  readonly now: number;
};

export const RunningNow = ({ running, workers, now }: RunningNowProps) => {
  const overview = useOverview();
  const upgrade = workers.find((worker) => worker.upgradeWait !== null)?.upgradeWait;
  return (
    <>
      {upgrade != null && (
        <p role="status" className="mb-3 text-sm text-muted-foreground">
          {upgradeWaitLine(upgrade)}
        </p>
      )}
      {running.length === 0 ? (
        <EmptyLine>{nothingRunning(workers)}</EmptyLine>
      ) : (
        <div className="-mx-2">
          <Table>
            <TableHeader>
              <TableRow variant="static">
                <TableHead>Item</TableHead>
                <TableHead className="max-md:hidden">Loop</TableHead>
                <TableHead className="max-lg:hidden">Agent</TableHead>
                <TableHead className="max-lg:hidden">Worker</TableHead>
                <TableHead className="max-sm:hidden">Started</TableHead>
                <TableHead className="text-right">Last activity</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {running.map((entry) => (
                <RunningRow key={entry.attempt.id} running={entry} overview={overview} now={now} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
};
