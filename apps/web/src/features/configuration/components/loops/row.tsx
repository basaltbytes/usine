import { loopParams } from "~/lib/configuration/loops";
import { Link, useNavigate } from "@tanstack/react-router";
import type { LoopFileView } from "@usine/orchestrator/operator";
import { FillCell } from "~/components/fill-cell";
import { TableCell } from "~/components/ui/table";
import { LoopState } from "~/features/configuration/components/loops/state";
import { type PauseLoop } from "~/features/configuration/components/loops/list";
import { PauseButton } from "~/features/configuration/components/loops/pause-button";
import { OpeningRow, rowLinkClass } from "~/components/opening-row";
import { approvalLabel, triggerConditionEntries } from "~/features/configuration/strings";
import { useStream } from "~/lib/configuration/capabilities";
import { streamLabel } from "~/lib/strings";
import { TextTooltip } from "~/components/text-tooltip";

type LoopRowProps = {
  /** The project whose Loops page lists the row. */
  readonly project: string;
  readonly loop: LoopFileView;
  readonly pause: PauseLoop | null;
};

export const LoopRow = ({ loop, pause, project }: LoopRowProps) => {
  const trigger = triggerConditionEntries(loop)
    .map(([key, value]) => (key === "if" ? value : `${key}: ${value}`))
    .join(" · ");
  const navigate = useNavigate();
  const params = loopParams(loop.name, project);
  const stream = useStream(loop.stream);
  return (
    <OpeningRow open={() => void navigate({ to: "/projects/$project/loops/$loop", params })}>
      <TableCell size="roomy">
        <Link
          to="/projects/$project/loops/$loop"
          params={params}
          onClick={(event) => event.stopPropagation()}
          className={rowLinkClass}
        >
          {loop.name.split("/").at(-1)}
        </Link>
      </TableCell>
      <TableCell>{stream === undefined ? loop.stream : streamLabel(stream)}</TableCell>
      <FillCell className="hidden lg:table-cell">
        <TextTooltip text={trigger} repeats>
          <code className="block truncate font-mono text-xs text-muted-foreground ligatures-none">
            {trigger}
          </code>
        </TextTooltip>
      </FillCell>
      <TableCell className="hidden sm:table-cell">{loop.agent}</TableCell>
      <TableCell className="hidden md:table-cell">{approvalLabel(loop.approval)}</TableCell>
      <TableCell>
        <LoopState paused={loop.paused} />
      </TableCell>
      <TableCell className="text-right">
        {pause !== null && <PauseButton loop={loop} pause={pause} variant="ghost" />}
      </TableCell>
    </OpeningRow>
  );
};
