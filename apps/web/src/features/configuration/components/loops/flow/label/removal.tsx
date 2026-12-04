import { useId } from "react";
import { Button } from "~/components/ui/button";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";

const copy = flowCopy.label;

type LabelRemovalProps = {
  readonly name: string;
  /** Whether the label is new in this page's drafts, so that no save created it yet. */
  readonly isNew: boolean;
  /** The loops of the project that use the label, by short name. */
  readonly users: ReadonlyArray<string>;
  readonly remove: () => void;
  readonly cancel: () => void;
  readonly className?: string | undefined;
};

/** Asks before Delete label deletes a label's declaration, and says what stays. */
export const LabelRemoval = ({
  name,
  isNew,
  users,
  remove,
  cancel,
  className,
}: LabelRemovalProps) => {
  const titleId = useId();
  return (
    <div
      className={cn("flex flex-col gap-3 text-sm", className)}
      role="alertdialog"
      aria-labelledby={titleId}
    >
      <p id={titleId} className="font-medium">
        {copy.removeTitle(name)}
      </p>
      <p className="text-xs text-muted-foreground">
        {isNew ? copy.removeNew : users.length === 0 ? copy.removeUnused : copy.removeUsed(users)}
      </p>
      <div className="flex gap-2">
        <Button
          variant="destructive"
          size="sm"
          ref={(element: HTMLButtonElement | null) => element?.focus({ preventScroll: true })}
          onClick={remove}
        >
          {copy.remove}
        </Button>
        <Button variant="ghost" size="sm" onClick={cancel}>
          {copy.cancel}
        </Button>
      </div>
    </div>
  );
};
