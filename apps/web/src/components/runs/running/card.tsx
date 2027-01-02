import { PreviewCard } from "@base-ui/react/preview-card";
import { ArrowsClockwiseIcon, HardDrivesIcon, type Icon } from "@phosphor-icons/react";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { HarnessMark } from "~/components/harness-mark";
import { StateGlyph } from "~/components/runs/running/state-mark";
import { HoverCard, HoverCardContent } from "~/components/ui/hover-card";
import { type RunningRow, runningTitleOf } from "~/lib/runs/running";
import { hourMinuteLabel, modelLine } from "~/lib/strings";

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
      {runningTitleOf(row)}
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
        <span className="truncate">{modelLine(row.brain, " ")}</span>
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

const RunningCardContext = createContext<PreviewCard.Handle<RunningRow> | null>(null);

/** Returns the handle of the card that `RunningCards` renders. */
export const useRunningCard = (): PreviewCard.Handle<RunningRow> => {
  const card = useContext(RunningCardContext);
  if (card === null) throw new Error("useRunningCard must be used within RunningCards.");
  return card;
};

type RunningCardsProps = { readonly children: ReactNode };

/**
 * Renders `children` and the card beside the row of a run under the pointer. All rows in `children`
 * have one card, so that it moves from row to row without closing.
 */
export const RunningCards = ({ children }: RunningCardsProps) => {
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
    <RunningCardContext value={card}>
      <div ref={list}>{children}</div>
      <HoverCard handle={card}>
        {({ payload }) => (
          <HoverCardContent
            variant="detail"
            side="right"
            align="start"
            // The row ends 16px before the sidebar does.
            sideOffset={28}
            alignOffset={-6}
          >
            {payload !== undefined && <Card row={payload} />}
          </HoverCardContent>
        )}
      </HoverCard>
    </RunningCardContext>
  );
};
