import type { ComponentProps, ReactElement } from "react";
import { CommandButton } from "~/components/command-palette/button";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";

type IconActionProps = Omit<
  ComponentProps<typeof Button>,
  "aria-label" | "children" | "size" | "tone" | "variant"
> & {
  /** The action in words, such as `Disconnect Claude`: the tooltip and the accessible name. */
  readonly label: string;
  /** Whether the command palette also lists the action, under `label`. */
  readonly command?: boolean;
  /** The icon. */
  readonly children: ReactElement;
};

/**
 * Renders an action as a 32px ghost icon button, 44px on a phone, whose tooltip names it. For an
 * action at the end of a row, where the row already says what it acts on.
 */
export const IconAction = ({ label, command = false, children, ...props }: IconActionProps) => {
  const button = {
    ...props,
    type: "button",
    variant: "ghost",
    tone: "muted",
    size: "icon-lg",
    className: "max-sm:size-11 pointer-coarse:size-11",
    "aria-label": label,
  } as const;
  return (
    <TextTooltip text={label} repeats>
      {command ? (
        <CommandButton command={label} {...button}>
          {children}
        </CommandButton>
      ) : (
        <Button {...button}>{children}</Button>
      )}
    </TextTooltip>
  );
};
