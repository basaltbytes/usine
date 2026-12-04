import { loopParams } from "~/lib/configuration/loops";
import { Link, useNavigate } from "@tanstack/react-router";
import type { QuarantinedLoopView } from "@usine/orchestrator/operator";
import { TableCell } from "~/components/ui/table";
import { NotLoaded } from "~/features/configuration/components/section";
import { OpeningRow, rowLinkClass } from "~/components/opening-row";
import { TextTooltip } from "~/components/text-tooltip";

type QuarantinedRowProps = {
  /** The project whose Loops page lists the row. */
  readonly project: string;
  readonly loop: QuarantinedLoopView;
};

export const QuarantinedRow = ({ project, loop }: QuarantinedRowProps) => {
  const navigate = useNavigate();
  const params = loopParams(loop.name, project);
  return (
    <OpeningRow open={() => void navigate({ to: "/projects/$project/loops/$loop", params })}>
      <TableCell size="roomy">
        <Link
          to="/projects/$project/loops/$loop"
          params={params}
          onClick={(event) => event.stopPropagation()}
          className={rowLinkClass}
        >
          {loop.name}
        </Link>
      </TableCell>
      <TableCell colSpan={4} className="max-w-0">
        <TextTooltip text={loop.error.message} repeats>
          <p className="truncate text-destructive">{loop.error.message}</p>
        </TextTooltip>
      </TableCell>
      <TableCell>
        <NotLoaded />
      </TableCell>
      <TableCell />
    </OpeningRow>
  );
};
