import { CheckIcon, XIcon } from "@phosphor-icons/react";
import { UsineMark } from "~/components/usine-mark";
import { useNow } from "~/hooks/use-now";
import type { AttemptTime, RunPhase } from "~/lib/runs/header";
import { shortDurationLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";

const dotTone = (phase: RunPhase): string => {
  switch (phase) {
    case "pending":
    case "queued":
      return "bg-run-active";
    case "canceled":
    case "paused":
      return "bg-faint";
    case "handed-off":
    case "unknown":
      return "bg-muted-foreground";
    default:
      return "bg-run-waiting";
  }
};

type StateGlyphProps = { readonly phase: RunPhase };

/** Renders the mark of a run's state in a 16px box: the usine mark, a cross, a check, or a dot. */
export const StateGlyph = ({ phase }: StateGlyphProps) => (
  <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
    {phase === "running" || phase === "reconnecting" || phase === "stopping" ? (
      <UsineMark
        running
        className={cn(
          "size-3.5",
          phase === "running" ? "text-run-active" : "text-muted-foreground",
        )}
      />
    ) : phase === "failed" ? (
      <XIcon weight="bold" className="size-3.5 text-run-failed" />
    ) : phase === "succeeded" ? (
      <CheckIcon weight="bold" className="size-3.5 text-run-succeeded" />
    ) : (
      <span className={cn("size-2 rounded-full", dotTone(phase))} />
    )}
  </span>
);

type ElapsedProps = {
  readonly time: AttemptTime;
  /** Milliseconds added to the time, such as those of earlier attempts. */
  readonly extra?: number;
};

const Counting = ({ time, extra = 0 }: ElapsedProps) => {
  const now = useNow(1_000);
  return <>{shortDurationLabel(extra + now - Date.parse(time.startedAt))}</>;
};

/** Renders how long an attempt has run, which counts until its end. */
export const Elapsed = ({ time, extra = 0 }: ElapsedProps) => (
  <span className="tabular-nums">
    {time.endedAt === null ? (
      <Counting time={time} extra={extra} />
    ) : (
      shortDurationLabel(extra + Date.parse(time.endedAt) - Date.parse(time.startedAt))
    )}
  </span>
);
