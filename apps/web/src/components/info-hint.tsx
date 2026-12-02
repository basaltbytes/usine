import { InfoIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";

type InfoHintProps = {
  /** The button's name for assistive technology, such as `About the harness`. */
  readonly label: string;
  /** The detail, as one or more paragraphs. */
  readonly children: ReactNode;
};

/**
 * Renders an info icon button that shows a detail a reader can do without. The detail opens on
 * hover, on keyboard activation, and on a tap, so it also works on a phone.
 */
export const InfoHint = ({ label, children }: InfoHintProps) => (
  <Popover>
    <PopoverTrigger
      openOnHover
      delay={100}
      render={
        // The icon is 20px; the pseudo-element makes its target 36px without reaching the label
        // before it or the control under it.
        <Button
          type="button"
          tone="muted"
          variant="ghost"
          size="icon-xs"
          className="relative before:absolute before:-top-2.5 before:-right-2.5 before:-bottom-1.5 before:-left-1.5"
        />
      }
      aria-label={label}
    >
      <InfoIcon aria-hidden="true" className="size-3.5" />
    </PopoverTrigger>
    <PopoverContent variant="detail" side="top" align="start" className="w-64">
      <div className="space-y-2 leading-5">{children}</div>
    </PopoverContent>
  </Popover>
);
