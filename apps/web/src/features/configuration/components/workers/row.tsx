import { PreflightAction } from "./action";
import { Link } from "@tanstack/react-router";
import type { WorkerConfigurationView } from "@usine/api/configuration";
import { FillCell } from "~/components/fill-cell";
import { TableCell } from "~/components/ui/table";
import { PreflightState } from "~/features/configuration/components/workers/preflight";
import { OpeningRow, rowLinkClass } from "~/components/opening-row";
import { SlotCells } from "~/features/configuration/components/workers/slots";
import { workerKindLabel, workerPlace } from "~/features/configuration/strings";
import { useNow } from "~/hooks/use-now";
import { StateMark } from "~/components/status-badge";
import { creationFailureTitle, nextCreationLine, workerPausedLine } from "~/lib/workers/strings";
import { TextTooltip } from "~/components/text-tooltip";

type WorkerRowProps = { readonly worker: WorkerConfigurationView };

export const WorkerRow = ({ worker }: WorkerRowProps) => {
  const now = useNow(15_000);
  const params = { worker: worker.name };
  return (
    <OpeningRow>
      <TableCell size="roomy">
        <Link
          to="/configuration/workers/$worker"
          params={params}
          data-row-link
          className={rowLinkClass}
        >
          {worker.name}
        </Link>
      </TableCell>
      <TableCell>{workerKindLabel[worker.kind]}</TableCell>
      <TableCell variant="mono" className="hidden @2xl:table-cell">
        {workerPlace(worker)}
      </TableCell>
      <TableCell variant="count">
        {worker.slots === null ? (
          <span className="text-muted-foreground">{worker.maxConcurrentAttempts} max</span>
        ) : (
          <span className="inline-flex items-center gap-2">
            <SlotCells slots={worker.slots} />
            <span className="max-sm:sr-only">
              {worker.slots.leased} of {worker.slots.capacity}
            </span>
          </span>
        )}
      </TableCell>
      <FillCell className="whitespace-normal">
        {worker.paused && (
          <p className="text-xs text-muted-foreground">
            <StateMark state="paused" className="mr-1.5 align-middle" />
            {workerPausedLine}
          </p>
        )}
        <PreflightState worker={worker} />
        <PreflightAction worker={worker} />
        {worker.provisioning?.blocked === true && (
          <TextTooltip text={worker.provisioning.message}>
            <p className="text-xs text-destructive tabular-nums">
              {creationFailureTitle(worker.provisioning)}.{" "}
              {nextCreationLine(worker.provisioning, now)}
            </p>
          </TextTooltip>
        )}
      </FillCell>
    </OpeningRow>
  );
};
