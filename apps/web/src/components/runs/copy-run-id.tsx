import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import type { RunId } from "@usine/core/run";
import type { ReactNode } from "react";
import { TextTooltip } from "~/components/text-tooltip";
import { useCopied } from "~/hooks/use-copied";
import { runMenu } from "~/lib/runs/strings";
import { cn } from "~/lib/utils";

type CopyRunIdProps = {
  readonly id: RunId;
  /** What stands before the ID in the button. */
  readonly children?: ReactNode;
  /** Whether the copy icon shows only on hover and focus; its width is reserved. */
  readonly quiet?: boolean;
  readonly className?: string;
};

/** Renders the first 8 characters of a run's ID as a button that copies the whole ID. */
export const CopyRunId = ({ id, children, quiet = false, className }: CopyRunIdProps) => {
  const { copied, copy } = useCopied(id);
  return (
    <TextTooltip text={copied ? runMenu.copied : runMenu.copyRunId}>
      <button
        type="button"
        // The tooltip says Copied, so it stays open through the press.
        onClick={copy}
        className={cn(
          "group/copy -mx-1 inline-flex items-center gap-1 rounded-sm px-1 outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
          className,
        )}
      >
        {children}
        <span className="font-mono text-xs">{id.slice(0, 8)}</span>
        {copied ? (
          <CheckIcon aria-hidden="true" className="size-3 text-run-succeeded" />
        ) : (
          <CopyIcon
            aria-hidden="true"
            className={cn(
              "size-3 text-muted-foreground",
              quiet &&
                "opacity-0 group-hover/copy:opacity-100 group-focus-visible/copy:opacity-100",
            )}
          />
        )}
      </button>
    </TextTooltip>
  );
};
