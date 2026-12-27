import { XIcon } from "@phosphor-icons/react";
import { StateMark } from "~/components/status-badge";
import { TextTooltip } from "~/components/text-tooltip";
import type { Verdict } from "~/lib/runs/result";
import { cn } from "~/lib/utils";

type VerdictGlyphProps = { readonly verdict: Verdict };

/** The verdict's mark: a cross for a failed Run, else a dot in the state's tone. */
const VerdictGlyph = ({ verdict }: VerdictGlyphProps) =>
  verdict.state === "Failed" ? (
    <XIcon aria-hidden="true" weight="bold" className="size-3 shrink-0 text-run-failed" />
  ) : (
    <StateMark state={verdict.state} />
  );

type RunVerdictMarkProps = { readonly verdict: Verdict; readonly className?: string };

/**
 * A Run's verdict as its mark alone, in a 12px box, with the verdict's text as tooltip and
 * accessible name.
 */
export const RunVerdictMark = ({ verdict, className }: RunVerdictMarkProps) => (
  <TextTooltip text={verdict.text}>
    <span
      role="img"
      aria-label={verdict.text}
      data-slot="run-verdict-mark"
      className={cn("flex size-3 items-center justify-center", className)}
    >
      <VerdictGlyph verdict={verdict} />
    </span>
  </TextTooltip>
);
