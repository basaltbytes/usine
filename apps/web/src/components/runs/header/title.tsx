import { ArrowsClockwiseIcon } from "@phosphor-icons/react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { TextTooltip } from "~/components/text-tooltip";
import { SheetTitle } from "~/components/ui/sheet";
import { observeResize } from "~/lib/observe-resize";
import type { RunHeaderFacts } from "~/lib/runs/header";
import { pausedSuffix } from "~/lib/runs/strings";
import { cn } from "~/lib/utils";

type RunTitleProps = {
  readonly facts: Pick<RunHeaderFacts, "loopPaused" | "number" | "title">;
  /** Whether the title names the drawer, whose title is a dialog title instead of an `h1`. */
  readonly dialog: boolean;
  readonly style?: CSSProperties;
};

/**
 * Renders the number and title of the item that a run works on, or its loop, on at most two lines.
 * A cut title shows whole in a tooltip.
 */
export const RunTitle = ({
  facts: { loopPaused, number, title },
  dialog,
  style,
}: RunTitleProps) => {
  const box = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Only the laid-out heading tells whether its title is cut.
  useEffect(() => {
    const at = box.current;
    if (at === null) return;
    // The box stays when the tooltip puts another heading in place of this one.
    const measure = () => {
      const heading = at.firstElementChild;
      if (heading !== null) setCut(heading.scrollHeight > heading.clientHeight + 2);
    };
    return observeResize([at], measure);
  }, [title]);
  const Element = dialog ? SheetTitle : "h1";
  return (
    <div ref={box} className="min-w-0 flex-1">
      <TextTooltip text={cut ? title : undefined} repeats>
        <Element
          className={cn(
            "line-clamp-2 font-semibold wrap-anywhere text-pretty",
            dialog ? "text-lg" : "text-xl",
          )}
          {...(style === undefined ? {} : { style })}
        >
          {number === null ? (
            <ArrowsClockwiseIcon
              aria-hidden="true"
              className="mr-1.5 inline size-[0.9em] align-[-0.1em] text-muted-foreground"
            />
          ) : (
            <span className="font-normal text-muted-foreground tabular-nums">#{number} </span>
          )}
          {title}
          {number === null && loopPaused && (
            <span className="font-normal text-muted-foreground">{pausedSuffix}</span>
          )}
        </Element>
      </TextTooltip>
    </div>
  );
};
