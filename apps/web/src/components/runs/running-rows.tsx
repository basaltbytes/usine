import { PreviewCard } from "@base-ui/react/preview-card";
import { ArrowsClockwiseIcon, HardDrivesIcon, type Icon } from "@phosphor-icons/react";
import { createLink } from "@tanstack/react-router";
import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { HarnessMark } from "~/components/harness-mark";
import { ItemMark } from "~/components/item/mark";
import { SourceItem } from "~/components/item/source";
import { RepositoryMark } from "~/components/repository-mark";
import { Elapsed } from "~/components/runs/header/state";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "~/components/ui/hover-card";
import { SidebarMenu, SidebarMenuItem } from "~/components/ui/sidebar";
import { UsineMark } from "~/components/usine-mark";
import { useProjectLinks } from "~/hooks/use-project-links";
import type { RunningGroup, RunningRow } from "~/lib/runs/running";
import { hourMinuteLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";

const titleOf = ({ item, source, loop }: RunningRow) => item?.title ?? source?.label ?? loop;

type StateGlyphProps = Pick<RunningRow, "status">;

/** The state in a 16px box: the usine mark while an agent works, else a dot. */
const StateGlyph = ({ status }: StateGlyphProps) => (
  <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
    {status === "running" ? (
      <UsineMark running className="size-3 text-run-active" />
    ) : (
      <span
        className={cn(
          "size-1.5 rounded-full",
          status === "failed" ? "bg-run-failed" : "bg-needs-you",
        )}
      />
    )}
  </span>
);

type FactProps = { readonly icon: Icon; readonly children: ReactNode };

const Fact = ({ icon: Glyph, children }: FactProps) => (
  <div className="flex items-center gap-2">
    <span className="flex size-4 shrink-0 items-center justify-center">
      <Glyph aria-hidden="true" className="size-3.5" />
    </span>
    {children}
  </div>
);

type CardProps = { readonly row: RunningRow };

const Card = ({ row }: CardProps) => (
  <div className="flex flex-col gap-1.5 text-muted-foreground">
    <p className="line-clamp-3 pb-1 text-sm font-medium text-pretty text-foreground">
      {titleOf(row)}
    </p>
    {(row.step !== null || row.reason !== null) && (
      <div className="flex min-w-0 gap-2">
        <StateGlyph status={row.status} />
        {row.step === null ? (
          <span className="line-clamp-2 text-foreground">{row.reason}</span>
        ) : (
          <span className="truncate">
            {row.step.verb} <span className="font-mono text-foreground">{row.step.subject}</span>
          </span>
        )}
      </div>
    )}
    {(row.item !== null || row.source !== null) && (
      <Fact icon={ArrowsClockwiseIcon}>{row.loop}</Fact>
    )}
    {row.brain !== null && (
      <div className="flex min-w-0 items-center gap-2">
        <HarnessMark harness={row.brain.harness} />
        <span className="truncate">
          {row.brain.model} {row.brain.effort}
        </span>
      </div>
    )}
    {row.worker !== null && (
      <Fact icon={HardDrivesIcon}>
        <span className="truncate">{row.worker}</span>
        {row.startedAt !== null && (
          <time dateTime={row.startedAt} className="ml-auto tabular-nums">
            {hourMinuteLabel(row.startedAt)}
          </time>
        )}
      </Fact>
    )}
  </div>
);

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

type RowAnchorProps = Readonly<ComponentProps<"a">> & { readonly selected: boolean };

/** A row's link, whose fill reaches both edges of the sidebar. */
const RowAnchor = ({ selected, ...props }: RowAnchorProps) => (
  <a
    {...props}
    className={cn(
      "flex h-7 w-full min-w-0 items-center gap-2 pr-3.5 pl-4 text-left outline-none group-data-[variant=inset]:pr-5.5 group-data-[variant=inset]:pl-6 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
      selected
        ? "bg-foreground/10 text-foreground"
        : "text-sidebar-foreground hover:bg-foreground/5",
    )}
  />
);

const RowLink = createLink(RowAnchor);

type RowProps = {
  readonly row: RunningRow;
  readonly card: PreviewCard.Handle<RunningRow>;
  /** Whether the page of the row's run is open. */
  readonly selected: boolean;
};

const Row = ({ row, card, selected }: RowProps) => {
  const links = useProjectLinks();
  const { item, source, startedAt, status, target } = row;
  const link =
    target._tag === "Run"
      ? links.run(row.repository, target.runId)
      : links.task(row.repository, target.number);
  return (
    <HoverCardTrigger
      handle={card}
      payload={row}
      delay={350}
      closeDelay={120}
      render={<RowLink {...link} selected={selected} />}
      aria-label={`${item === null ? "" : `#${item.number} `}${titleOf(row)}`}
      aria-description={row.word}
      aria-current={selected ? "page" : undefined}
    >
      <LeadingMark row={row} />
      <span className="min-w-0 flex-1 truncate">
        {item !== null && (
          <span className="text-muted-foreground tabular-nums">#{item.number} </span>
        )}
        {source === null ? titleOf(row) : <SourceItem item={source} linked={false} />}
      </span>
      <span className="-mr-0.5 flex shrink-0 items-center gap-1">
        <span
          className={cn(
            "text-xs",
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
    </HoverCardTrigger>
  );
};

type GroupProps = {
  readonly group: RunningGroup;
  readonly card: PreviewCard.Handle<RunningRow>;
  readonly openRun: string | undefined;
};

const Group = ({ group: { project, rows }, card, openRun }: GroupProps) => {
  const heading = useId();
  return (
    <div
      {...(project === null ? {} : { role: "group", "aria-labelledby": heading })}
      className="not-first:mt-1.5"
    >
      {project !== null && (
        <h3
          id={heading}
          className="flex h-7 items-center gap-2 px-4 text-xs text-muted-foreground group-data-[variant=inset]:px-6"
        >
          <RepositoryMark repository={project.repository} />
          <span className="min-w-0 flex-1 truncate">{project.name}</span>
        </h3>
      )}
      <SidebarMenu spacing="flush">
        {rows.map((row) => (
          <SidebarMenuItem key={row.key}>
            <Row
              row={row}
              card={card}
              selected={row.target._tag === "Run" && row.target.runId === openRun}
            />
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </div>
  );
};

type RunningRowsProps = {
  readonly groups: ReadonlyArray<RunningGroup>;
  /** The run whose page is open, if any. */
  readonly openRun: string | undefined;
};

/**
 * Renders the rows of the sidebar's Running section, whose fill reaches both edges of the sidebar,
 * with a card beside the row under the pointer.
 */
export const RunningRows = ({ groups, openRun }: RunningRowsProps) => {
  // One card for all rows, so that it moves from row to row without closing.
  const [card] = useState(() => PreviewCard.createHandle<RunningRow>());
  const list = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- A scroll of the sidebar, an ancestor, moves the rows away from the card.
  useEffect(() => {
    const close = ({ target }: Event) => {
      if (target instanceof Node && target.contains(list.current) && card.isOpen) card.close();
    };
    document.addEventListener("scroll", close, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", close, { capture: true });
  }, [card]);
  return (
    <div ref={list} className="-mx-2 group-data-[variant=inset]:-mx-4">
      {groups.map((group) => (
        <Group key={group.project?.id ?? "none"} group={group} card={card} openRun={openRun} />
      ))}
      <HoverCard handle={card}>
        {({ payload }) => (
          <HoverCardContent
            variant="detail"
            side="right"
            align="start"
            sideOffset={12}
            alignOffset={-6}
          >
            {payload !== undefined && <Card row={payload} />}
          </HoverCardContent>
        )}
      </HoverCard>
    </div>
  );
};
