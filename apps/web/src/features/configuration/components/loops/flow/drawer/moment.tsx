import type { LabelTarget } from "@usine/core/effect";
import { TextTooltip } from "~/components/text-tooltip";
import { TargetMark } from "~/features/configuration/components/loops/flow/item-kind";
import { MomentIcon } from "~/features/configuration/components/loops/flow/moment-icon";
import { LabelToken } from "~/features/configuration/components/loops/flow/row";
import {
  changesLabels,
  type FlowLoop,
  type LabelChange,
  type MomentKind,
} from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";

const copy = flowCopy.drawer;

type MomentTitleProps = {
  readonly loop: FlowLoop;
  /** The moment's kind, or `null` for a moment that the Flow view has no row for. */
  readonly kind: MomentKind | null;
  readonly title: string;
  /** The item to name after the title, or `null` for none. */
  readonly target: LabelTarget | null;
  readonly className?: string;
};

/** A moment's icon and title, and the item whose labels change. */
export const MomentTitle = ({ loop, kind, title, target, className }: MomentTitleProps) => (
  <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
    {kind !== null && <MomentIcon kind={kind} />}
    {kind === "outcome" ? (
      // An outcome is declared by the loop: a named tag. The built-in moments are plain text.
      <TextTooltip text={copy.declaredOutcome}>
        <span className="truncate rounded-sm border border-input bg-secondary px-1.5 py-px font-mono text-foreground">
          {title}
        </span>
      </TextTooltip>
    ) : (
      <span className="truncate text-muted-foreground">{title}</span>
    )}
    {target !== null && <TargetMark loop={loop} target={target} />}
  </span>
);

type ChangesProps = { readonly change: LabelChange };

/** The labels that a change adds and removes, or that it changes none. */
export const Changes = ({ change }: ChangesProps) => (
  <span className="flex min-w-0 flex-1 flex-wrap gap-x-2.5 gap-y-0.5">
    {changesLabels(change) ? (
      <>
        {change.add.map((name) => (
          <LabelToken key={`add:${name}`} name={name} change="add" />
        ))}
        {change.remove.map((name) => (
          <LabelToken key={`remove:${name}`} name={name} change="remove" />
        ))}
      </>
    ) : (
      <span className="text-muted-foreground/70">{copy.noChange}</span>
    )}
  </span>
);
