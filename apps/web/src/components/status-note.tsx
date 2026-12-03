import { CheckCircleIcon, CircleDashedIcon, WarningIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

const tones = {
  success: { Icon: CheckCircleIcon, weight: "fill", color: "text-run-succeeded" },
  warning: { Icon: WarningIcon, weight: "fill", color: "text-warning" },
  pending: { Icon: CircleDashedIcon, weight: "regular", color: "text-muted-foreground" },
} as const;

type StatusNoteProps = {
  /** `success` for something that works, `warning` for something to fix, `pending` for not yet known. */
  readonly tone: keyof typeof tones;
  /** The status in words, so that colour is never the only signal. */
  readonly children: ReactNode;
  readonly className?: string;
};

/** Renders a setup or connection status: an icon in the tone's colour, then the status in words. */
export const StatusNote = ({ tone, children, className }: StatusNoteProps) => {
  const { Icon, weight, color } = tones[tone];
  return (
    <span
      data-slot="status-note"
      data-tone={tone}
      className={cn(
        "inline-flex items-center gap-1.5 text-xs font-medium",
        tone === "pending" && "font-normal text-muted-foreground",
        className,
      )}
    >
      <Icon aria-hidden="true" weight={weight} className={cn("size-3.5 shrink-0", color)} />
      {children}
    </span>
  );
};
