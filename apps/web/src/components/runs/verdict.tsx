import { StateMark } from "~/components/status-badge";
import type { Verdict } from "~/lib/runs/result";
import { cn } from "~/lib/utils";

type RunVerdictProps = {
  readonly verdict: Verdict;
  /** Whether the dot shows; pass `false` where the state's dot is drawn elsewhere. */
  readonly marked?: boolean;
  readonly className?: string;
};

/** Renders a Run's verdict: a dot in its state's tone, then its outcome or state. */
export const RunVerdict = ({ verdict, marked = true, className }: RunVerdictProps) => (
  <span
    data-slot="run-verdict"
    className={cn(
      "inline-flex items-center gap-2 text-xs font-medium whitespace-nowrap text-foreground",
      className,
    )}
  >
    {marked && <StateMark state={verdict.state} />}
    {verdict.text}
  </span>
);
