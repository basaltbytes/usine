import { CaretRightIcon } from "@phosphor-icons/react";
import type { RunId } from "@usine/core/run";
import { useState } from "react";
import { RunningRows } from "~/components/runs/running-rows";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import { SidebarGroup, SidebarGroupContent, SidebarGroupLabel } from "~/components/ui/sidebar";
import type { RunningGroup } from "~/lib/runs/running";
import { runningTitle } from "~/lib/runs/strings";
import { sidebarFoldMemory } from "~/lib/sidebar-folds";

const folds = sidebarFoldMemory(() => window.localStorage);

type RunningSectionProps = {
  readonly groups: ReadonlyArray<RunningGroup>;
  readonly openRun: RunId | undefined;
};

/**
 * The runs in progress and what waits for the operator, under a header that folds them. This
 * browser keeps the fold.
 */
export const RunningSection = ({ groups, openRun }: RunningSectionProps) => {
  const [folded, setFolded] = useState(() => folds.read("running"));
  return (
    <Collapsible
      open={!folded}
      onOpenChange={(open) => {
        setFolded(!open);
        folds.write("running", !open);
      }}
      render={<SidebarGroup spacing="section" />}
    >
      <SidebarGroupLabel className="group/running" render={<CollapsibleTrigger />}>
        <span className="flex items-center gap-1.5">
          <CaretRightIcon
            aria-hidden="true"
            className="size-3 group-data-panel-open/running:rotate-90"
          />
          {runningTitle}
          <span className="tabular-nums">
            {groups.reduce((count, { rows }) => count + rows.length, 0)}
          </span>
        </span>
      </SidebarGroupLabel>
      <CollapsibleContent render={<SidebarGroupContent />}>
        <RunningRows groups={groups} openRun={openRun} />
      </CollapsibleContent>
    </Collapsible>
  );
};
