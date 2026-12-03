import { Link, useNavigate } from "@tanstack/react-router";
import type { LoopFileView, ConfigurationView } from "@usine/orchestrator/operator";
import { FillCell } from "~/components/fill-cell";
import { TableCell } from "~/components/ui/table";
import { LoopState } from "~/features/configuration/components/loops/state";
import { type PauseLoop } from "~/features/configuration/components/loops/list";
import { PauseButton } from "~/features/configuration/components/loops/pause-button";
import { OpeningRow, rowLinkClass } from "~/components/opening-row";
import { approvalLabel, triggerConditionEntries } from "~/features/configuration/strings";
import { triggerLabel } from "~/lib/strings";
import { TextTooltip } from "~/components/text-tooltip";

type LoopRowProps = {
  readonly projects: ConfigurationView["projects"];
  readonly loop: LoopFileView;
  readonly pause: PauseLoop | null;
};

export const LoopRow = ({ loop, pause, projects }: LoopRowProps) => {
  const trigger = triggerConditionEntries(loop)
    .map(([key, value]) => (key === "if" ? value : `${key}: ${value}`))
    .join(" · ");
  const project = projects.find((project) => loop.name.startsWith(`${project.id}/`));
  const navigate = useNavigate();
  const params = { loop: loop.name };
  return (
    <OpeningRow open={() => void navigate({ to: "/configuration/loops/$loop", params })}>
      <TableCell size="roomy">
        <Link
          to="/configuration/loops/$loop"
          params={params}
          onClick={(event) => event.stopPropagation()}
          className={rowLinkClass}
        >
          {loop.name.split("/").at(-1)}
        </Link>
      </TableCell>
      <TableCell className="max-w-40 whitespace-normal">
        {project === undefined ? (
          <span className="text-muted-foreground">None</span>
        ) : (
          <Link
            to="/configuration/projects/$project"
            params={{ project: project.id }}
            onClick={(event) => event.stopPropagation()}
            className="text-primary hover:underline"
          >
            {project.name}
          </Link>
        )}
      </TableCell>
      <TableCell>{triggerLabel(loop.stream)}</TableCell>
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
