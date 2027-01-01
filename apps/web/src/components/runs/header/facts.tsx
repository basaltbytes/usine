import { modelLine } from "~/lib/strings";
import { PreviewCard } from "@base-ui/react/preview-card";
import { ArrowsClockwiseIcon, HardDrivesIcon, type Icon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { RunDetailView } from "@usine/api/run";
import { Option } from "effect";
import { type ReactNode, useId, useState } from "react";
import { HarnessMark } from "~/components/harness-mark";
import { ItemMark, type ItemRef } from "~/components/item/mark";
import { OpenedIssue, SourceItem } from "~/components/item/source";
import { StateCard } from "~/components/runs/header/card";
import { Elapsed, StateGlyph } from "~/components/runs/header/state";
import { UsageFact } from "~/components/runs/usage";
import { TextTooltip } from "~/components/text-tooltip";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "~/components/ui/hover-card";
import { useHarnessLabel } from "~/lib/configuration/capabilities";
import type { RunHeaderFacts, RunReason } from "~/lib/runs/header";
import { addedBy, pausedSuffix, pullRequestLabel, runFact } from "~/lib/runs/strings";
import { cn } from "~/lib/utils";

const pressable =
  "rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset";

type FactProps = {
  readonly icon: Icon;
  readonly title: string;
  readonly children: ReactNode;
};

const Fact = ({ icon: Glyph, title, children }: FactProps) => (
  <TextTooltip text={title}>
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <Glyph aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="truncate">{children}</span>
    </span>
  </TextTooltip>
);

type ReasonProps = {
  readonly reason: RunReason;
  /** Shows the document of the event that opened the run. */
  readonly showTrigger: () => void;
};

const Reason = ({ reason, showTrigger }: ReasonProps) => {
  switch (reason._tag) {
    case "Approval":
      return (
        <button
          type="button"
          onClick={showTrigger}
          className={cn(pressable, "min-w-0 truncate text-left")}
        >
          {reason.ask.label === null ? (
            reason.ask.text
          ) : (
            <>
              <span className="text-foreground">{reason.ask.label}</span> {addedBy}{" "}
              <span className="text-foreground">{reason.ask.actor}</span>
            </>
          )}
        </button>
      );
    case "Failure":
      return (
        <TextTooltip text={reason.message}>
          <span className="text-ink-fail">{reason.title}</span>
        </TextTooltip>
      );
    case "FixRun":
      return (
        <Link
          to="."
          search={(previous) => ({ ...previous, run: reason.runId })}
          className={cn(pressable, "text-primary")}
        >
          {reason.label}
        </Link>
      );
  }
};

type PullRequestFactProps = { readonly pullRequest: ItemRef };

const PullRequestFact = ({ pullRequest }: PullRequestFactProps) => (
  <a
    href={pullRequest.url}
    target="_blank"
    rel="noreferrer"
    aria-label={pullRequestLabel(pullRequest.number)}
    className={cn(
      pressable,
      "inline-flex shrink-0 items-center gap-1 tabular-nums hover:text-foreground",
    )}
  >
    <ItemMark item={pullRequest} linked={false} numbered={false} tooltip={false} />#
    {pullRequest.number}
  </a>
);

type RunFactsProps = {
  readonly detail: RunDetailView;
  readonly facts: RunHeaderFacts;
  readonly placement: "page" | "drawer";
  /** What the action in flight does, in place of the state's word, or null for none. */
  readonly progress: string | null;
  /** The pull request, unless a button has it. */
  readonly pullRequest: ItemRef | null;
  readonly shared: boolean;
  readonly showTrigger: () => void;
};

/** Renders the facts of a run on one line that wraps between them, the state with its card first. */
export const RunFacts = ({
  detail,
  facts,
  placement,
  progress,
  pullRequest,
  shared,
  showTrigger,
}: RunFactsProps) => {
  const { run } = detail;
  const { brain, loop, reason, schedule, time, worker } = facts;
  const harnessLabel = useHarnessLabel();
  const [card] = useState(() => PreviewCard.createHandle());
  const stateId = useId();
  return (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-y-1 text-sm text-muted-foreground",
        placement === "page" ? "gap-x-4" : "gap-x-3",
      )}
    >
      <HoverCard handle={card}>
        <HoverCardTrigger
          handle={card}
          id={stateId}
          delay={250}
          // A touch screen has no hover.
          onClick={() => card.open(stateId)}
          render={
            <button
              type="button"
              className={cn(
                "-mx-1 flex shrink-0 items-center gap-1.5 rounded-sm px-1 outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset data-popup-open:bg-muted/60",
                shared && "[view-transition-name:run-state]",
              )}
            />
          }
        >
          <StateGlyph phase={facts.phase} />
          <span className="font-medium text-foreground">{progress ?? facts.word}</span>
          {time !== null && <Elapsed time={time} />}
        </HoverCardTrigger>
        <HoverCardContent variant="detail" align="start" alignOffset={0} className="w-64">
          <StateCard id={run.id} facts={facts} openedAt={run.openedAt} duration={detail.duration} />
        </HoverCardContent>
      </HoverCard>
      {reason !== null && <Reason reason={reason} showTrigger={showTrigger} />}
      {worker !== null && (
        <Fact icon={HardDrivesIcon} title={runFact.worker}>
          {worker}
        </Fact>
      )}
      {pullRequest !== null && <PullRequestFact pullRequest={pullRequest} />}
      {facts.item === null && Option.isSome(run.item.url) && <SourceItem item={run.item} />}
      {run.issues.map((issue) => (
        <OpenedIssue key={issue.number} issue={issue} />
      ))}
      {schedule !== null ? (
        <span>{schedule}</span>
      ) : (
        // Without an item, the title is the loop.
        facts.number !== null && (
          <Fact icon={ArrowsClockwiseIcon} title={runFact.loop}>
            {loop}
            {facts.loopPaused && pausedSuffix}
          </Fact>
        )
      )}
      <TextTooltip text={`${harnessLabel(brain.harness)}, ${facts.agent}`}>
        <span className="flex min-w-0 items-center gap-1.5">
          <HarnessMark harness={brain.harness} />
          <span className="truncate">{modelLine(brain, " ")}</span>
        </span>
      </TextTooltip>
      {placement === "page" && facts.tokens !== null && (
        <UsageFact usage={detail.usage} attempts={run.attempts} cost={facts.cost} />
      )}
    </div>
  );
};
