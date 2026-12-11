import { InfoIcon, WarningCircleIcon, WarningIcon } from "@phosphor-icons/react";
import type { NoticeSeverity } from "@usine/core/display";
import { severityLabel } from "~/lib/display/strings";
import { cn } from "~/lib/utils";

/** The one icon of each severity, and its colour. */
export const severityIcons = {
  information: { Icon: InfoIcon, color: "text-muted-foreground" },
  warning: { Icon: WarningIcon, color: "text-warning" },
  error: { Icon: WarningCircleIcon, color: "text-destructive" },
} as const;

type SeverityIconProps = {
  readonly severity: NoticeSeverity;
};

/** The icon of a severity in its colour, named for screen readers. */
export const SeverityIcon = ({ severity }: SeverityIconProps) => {
  const { Icon, color } = severityIcons[severity];
  return (
    <span data-severity={severity} className="inline-flex shrink-0">
      <Icon aria-hidden="true" weight="fill" className={cn("size-3.5", color)} />
      <span className="sr-only">{severityLabel[severity]}</span>
    </span>
  );
};
