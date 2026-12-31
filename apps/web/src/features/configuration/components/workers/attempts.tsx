import { useQuery } from "@tanstack/react-query";
import type { WorkerName } from "@usine/core/worker";
import { FillCell } from "~/components/fill-cell";
import { useOverview } from "~/components/item/identity";
import { RunningName } from "~/components/overview/running-name";
import { RunRow } from "~/components/overview/section";
import { Elapsed } from "~/components/runs/header/state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { UsineMark } from "~/components/usine-mark";
import { DetailSection } from "~/features/configuration/components/section";
import { workerAttemptsCopy } from "~/features/configuration/strings";
import { deskQuery } from "~/lib/desk/queries";

type WorkerAttemptsProps = { readonly worker: WorkerName };

/** Renders the attempts that run on `worker`, each opening its run, or nothing without one. */
export const WorkerAttempts = ({ worker }: WorkerAttemptsProps) => {
  const overview = useOverview();
  const { data: desk } = useQuery(deskQuery());
  const attempts = (desk?.running ?? []).filter(({ attempt }) => attempt.worker === worker);
  if (attempts.length === 0) return null;
  return (
    <DetailSection title={workerAttemptsCopy.title}>
      <div className="-mx-2">
        <Table>
          <TableHeader>
            <TableRow variant="static">
              <TableHead>{workerAttemptsCopy.item}</TableHead>
              <TableHead>{workerAttemptsCopy.agent}</TableHead>
              <TableHead className="text-right">{workerAttemptsCopy.elapsed}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {attempts.map((running) => (
              <RunRow key={running.attempt.id} run={running.run}>
                <FillCell>
                  <span className="flex min-w-0 items-center gap-2">
                    <UsineMark running className="size-3 shrink-0 text-run-active" />
                    <RunningName running={running} overview={overview} />
                  </span>
                </FillCell>
                <TableCell tone="muted">{running.attempt.agent}</TableCell>
                <TableCell tone="muted" className="text-right">
                  <Elapsed time={{ startedAt: running.attempt.startedAt, endedAt: null }} />
                </TableCell>
              </RunRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </DetailSection>
  );
};
