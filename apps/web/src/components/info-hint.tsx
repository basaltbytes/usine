import { InfoIcon } from "@phosphor-icons/react";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";

type InfoHintProps = {
  /** The button's name for assistive technology, such as `About the harness`. */
  readonly label: string;
  /** The detail that the tooltip shows on hover and keyboard focus. */
  readonly text: string;
};

/**
 * Renders an info icon button that shows `text` in a tooltip, for a detail that a reader can do
 * without.
 */
export const InfoHint = ({ label, text }: InfoHintProps) => (
  <Tooltip>
    <TooltipTrigger
      render={<Button type="button" tone="muted" variant="ghost" size="icon-xs" />}
      aria-label={label}
      aria-description={text}
    >
      <InfoIcon aria-hidden="true" className="size-3.5" />
    </TooltipTrigger>
    <TooltipContent className="max-w-64">{text}</TooltipContent>
  </Tooltip>
);
