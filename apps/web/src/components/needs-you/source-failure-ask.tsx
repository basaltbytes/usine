import { InfoIcon, WarningCircleIcon, WarningIcon } from "@phosphor-icons/react";
import type { SourceFailureNeed } from "@usine/api/needs";
import { Option } from "effect";
import type { ReactNode } from "react";
import { useState } from "react";
import { Markdown } from "~/components/markdown";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { needCopy, needDetailsLabel, severityLabel } from "~/lib/needs-you/strings";
import { cn } from "~/lib/utils";
import { FixLink } from "./fix-link";
import { NeedItem } from "./need-item";

type Severity = SourceFailureNeed["failure"]["severity"];

const severityIcons = {
  information: { Icon: InfoIcon, color: "text-muted-foreground" },
  warning: { Icon: WarningIcon, color: "text-warning" },
  error: { Icon: WarningCircleIcon, color: "text-destructive" },
} as const;

type SeverityIconProps = {
  readonly severity: Severity;
};

/** The icon of a severity in its colour, named for screen readers. */
const SeverityIcon = ({ severity }: SeverityIconProps) => {
  const { Icon, color } = severityIcons[severity];
  return (
    <span data-severity={severity} className="inline-flex shrink-0">
      <Icon aria-hidden="true" weight="fill" className={cn("size-3.5", color)} />
      <span className="sr-only">{severityLabel[severity]}</span>
    </span>
  );
};

type Repair = SourceFailureNeed["failure"]["repairs"][number];

/** A repair that opens an address. */
type OpenRepair = Extract<Repair, { readonly _tag: "Open" }>;

const opensAddress = (repair: Repair): repair is OpenRepair => repair._tag === "Open";

type RepairsProps = {
  readonly repairs: ReadonlyArray<OpenRepair>;
  readonly variant: "ghost" | "outline";
};

/** One button per repair that opens an address, in the order the reporter gave them. */
const Repairs = ({ repairs, variant }: RepairsProps) =>
  repairs.map(({ label, url }) => (
    <FixLink key={url.href} link={{ label, url: url.href }} variant={variant} />
  ));

type SourceFailureAskProps = {
  readonly need: SourceFailureNeed;
  readonly dismiss?: ReactNode;
};

/**
 * A failure that a plugin's source reported, or that the core reported about a plugin: its
 * severity's icon, its title, and a button for each of its repairs that opens an address; a repair
 * that names an operation has no button until the operations route exists (#1633). **Details**
 * shows its sentence, which the server built as Markdown, with the same buttons.
 */
export const SourceFailureAsk = ({ need, dismiss }: SourceFailureAskProps) => {
  const [showDetails, setShowDetails] = useState(false);
  const { failure } = need;
  // A source failure names no harness.
  const copy = needCopy(need, (harness) => harness);
  const addresses = failure.repairs.filter(opensAddress);
  const repairs = addresses.length > 0;
  return (
    <>
      <NeedItem
        copy={copy}
        heading={failure.title}
        icon={<SeverityIcon severity={failure.severity} />}
        loop={Option.getOrUndefined(failure.loop)}
        dismiss={dismiss}
        actions={repairs ? <Repairs repairs={addresses} variant="ghost" /> : undefined}
        menu={
          <DropdownMenuItem onClick={() => setShowDetails(true)}>
            {needDetailsLabel}
          </DropdownMenuItem>
        }
      />
      <Dialog open={showDetails} onOpenChange={setShowDetails}>
        <DialogContent className="max-h-[70dvh] overflow-y-auto wrap-anywhere">
          <DialogHeader>
            <div className="flex items-center gap-1.5">
              <SeverityIcon severity={failure.severity} />
              <DialogTitle>{failure.title}</DialogTitle>
            </div>
            <DialogDescription render={<div />}>
              <Markdown>{failure.message}</Markdown>
            </DialogDescription>
          </DialogHeader>
          {repairs && (
            <DialogFooter>
              <Repairs repairs={addresses} variant="outline" />
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
