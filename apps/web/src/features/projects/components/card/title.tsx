import { useProjectLinks } from "~/hooks/use-project-links";
import type { ProjectId } from "@usine/core/project";
import { Link } from "@tanstack/react-router";
import type { BoardTaskView } from "@usine/api/board";

import { taskNumber } from "~/lib/tasks/model";
import { TextTooltip } from "~/components/text-tooltip";

type CardTitleProps = {
  readonly project?: ProjectId | undefined;
  readonly item: BoardTaskView;
};

/** Renders the title as a link to the Task page at the originating Item's number. */
export const CardTitle = ({ item, project }: CardTitleProps) => {
  const projectLinks = useProjectLinks();
  return (
    <h3 className="text-sm/snug font-medium text-card-foreground">
      <TextTooltip text={item.title} repeats>
        <Link
          {...(project === undefined
            ? {
                ...projectLinks.task(item.repository, taskNumber(item)),
              }
            : {
                to: "/projects/$project/tasks/$number",
                params: { project, number: taskNumber(item) },
                search: { repository: item.repository },
              })}
          draggable={false}
          data-row-link
          className="block w-full text-left outline-none"
        >
          <span className="line-clamp-2">{item.title}</span>
        </Link>
      </TextTooltip>
    </h3>
  );
};
