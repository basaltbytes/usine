import { ArrowsClockwiseIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { RunId } from "@usine/core/run";
import { HarnessMark } from "~/components/harness-mark";
import { ItemMark } from "~/components/item/mark";
import { SourceItem } from "~/components/item/source";
import { Elapsed } from "~/components/runs/header/state";
import { useRunningCard } from "~/components/runs/running/card";
import { StateGlyph } from "~/components/runs/running/state-mark";
import { HoverCardTrigger } from "~/components/ui/hover-card";
import { SidebarMenuSubButton, SidebarMenuSubItem } from "~/components/ui/sidebar";
import { useProjectLinks } from "~/hooks/use-project-links";
import { opensRun, type RunningRow, runningTitleOf } from "~/lib/runs/running";
import { cn } from "~/lib/utils";

type LeadingMarkProps = { readonly row: RunningRow };

/** The mark of the harness that works on a row, or of its issue if no harness is known. */
const LeadingMark = ({ row: { brain, item } }: LeadingMarkProps) =>
  brain !== null ? (
    <HarnessMark harness={brain.harness} />
  ) : (
    <span className="flex size-4 shrink-0 items-center justify-center">
      {item === null ? (
        <ArrowsClockwiseIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
      ) : (
        <ItemMark item={item} linked={false} numbered={false} tooltip={false} />
      )}
    </span>
  );

type RowProps = {
  readonly row: RunningRow;
  /** Whether the page of the row's run is open. */
  readonly selected: boolean;
};

const Row = ({ row, selected }: RowProps) => {
  const links = useProjectLinks();
  const card = useRunningCard();
  const { item, source, startedAt, status, target } = row;
  const link =
    target._tag === "Run"
      ? links.run(row.repository, target.runId)
      : links.task(row.repository, target.number);
  return (
    <SidebarMenuSubButton
      isActive={selected}
      render={
        <HoverCardTrigger
          handle={card}
          payload={row}
          delay={350}
          closeDelay={120}
          render={<Link {...link} />}
        />
      }
      aria-label={`${item === null ? "" : `#${item.number} `}${runningTitleOf(row)}`}
      aria-description={row.word}
      aria-current={selected ? "page" : undefined}
    >
      <LeadingMark row={row} />
      <span className="min-w-0 flex-1 truncate">
        {item !== null && (
          <span className="font-normal text-muted-foreground tabular-nums">#{item.number} </span>
        )}
        {source === null ? runningTitleOf(row) : <SourceItem item={source} linked={false} />}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <span
          className={cn(
            "text-xs font-normal",
            status === "running"
              ? "text-muted-foreground"
              : status === "failed"
                ? "text-ink-fail"
                : "text-ink-wait",
          )}
        >
          {status === "running" && startedAt !== null ? (
            <Elapsed time={{ startedAt, endedAt: null }} />
          ) : (
            row.word
          )}
        </span>
        <StateGlyph status={status} />
      </span>
    </SidebarMenuSubButton>
  );
};

type RunningRowsProps = {
  readonly rows: ReadonlyArray<RunningRow>;
  /** The run whose page is open, if any. */
  readonly openRun: RunId | undefined;
};

/**
 * Renders the rows of runs as items of a `SidebarMenuSub`, inside the `RunningCards` that shows
 * the card of the row under the pointer.
 */
export const RunningRows = ({ rows, openRun }: RunningRowsProps) =>
  rows.map((row) => (
    <SidebarMenuSubItem key={row.key}>
      <Row row={row} selected={opensRun(row, openRun)} />
    </SidebarMenuSubItem>
  ));
