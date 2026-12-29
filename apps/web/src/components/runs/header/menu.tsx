import { ArrowSquareOutIcon, CheckIcon, DotsThreeIcon } from "@phosphor-icons/react";
import type { RunId } from "@usine/core/run";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import type { ItemRef } from "~/components/item/mark";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { useCopied } from "~/hooks/use-copied";
import { actionLabel, type RunAction } from "~/lib/runs/intervention/action-plan";
import { runActionLabel, runMenu } from "~/lib/runs/strings";

type GitHubItemProps = { readonly href: string; readonly children: ReactNode };

const GitHubItem = ({ href, children }: GitHubItemProps) => (
  <DropdownMenuLinkItem href={href} target="_blank" rel="noreferrer" closeOnClick>
    {children}
    <ArrowSquareOutIcon className="ml-auto text-muted-foreground" aria-hidden="true" />
  </DropdownMenuLinkItem>
);

/** `asking` is the open menu whose last entry is Confirm cancel. */
export type RunMenuState = { readonly open: boolean; readonly asking: boolean };

type CancelItemProps = {
  readonly asking: boolean;
  /** Whether the entry takes the focus when the menu opens. */
  readonly focused: boolean;
  readonly ask: () => void;
  readonly confirm: () => void;
};

const CancelItem = ({ asking, focused, ask, confirm }: CancelItemProps) => {
  const entry = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- The command that cancels opens the menu, which focuses itself; the entry takes the focus after it.
  useEffect(() => {
    if (!focused) return;
    const frame = requestAnimationFrame(() => entry.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focused]);
  return (
    <DropdownMenuItem
      ref={entry}
      closeOnClick={false}
      variant={asking ? "confirm" : "default"}
      onKeyDown={(event) => {
        // A key that is held down isn't an answer.
        if (event.repeat) event.preventBaseUIHandler();
      }}
      onClick={({ detail }) => {
        if (!asking) return ask();
        // Nor is the second half of a double click.
        if (detail > 1) return;
        confirm();
      }}
    >
      {asking ? runActionLabel.confirmCancel : runActionLabel.cancel}
    </DropdownMenuItem>
  );
};

type RunMenuProps = {
  /** The button that opens the menu. */
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly id: RunId;
  readonly actions: ReadonlyArray<RunAction>;
  readonly item: ItemRef | null;
  readonly pullRequest: ItemRef | null;
  readonly cancelable: boolean;
  readonly size: "icon" | "icon-sm";
  readonly busy: boolean;
  readonly state: RunMenuState;
  readonly setState: (state: RunMenuState) => void;
  readonly select: (action: RunAction) => void;
  readonly describe: (action: RunAction) => string | undefined;
  readonly cancel: () => void;
};

/**
 * Renders the run's menu. The first press on Cancel run turns the entry into Confirm cancel; the
 * second cancels. Closing the menu, or moving the mouse out of it, puts the entry back.
 */
export const RunMenu = ({
  trigger,
  id,
  actions,
  item,
  pullRequest,
  cancelable,
  size,
  busy,
  state: { open, asking },
  setState,
  select,
  describe,
  cancel,
}: RunMenuProps) => {
  const { copied, copy } = useCopied(id);
  return (
    <DropdownMenu
      open={open}
      // The entry keeps its words while the closing menu fades, and has them back on opening.
      onOpenChange={(next) => setState({ open: next, asking: next ? false : asking })}
    >
      <DropdownMenuTrigger
        ref={trigger}
        disabled={busy}
        render={<Button variant="ghost" tone="muted" size={size} />}
        aria-label={runMenu.label}
      >
        <DotsThreeIcon weight="bold" className="size-4" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-auto min-w-52"
        onPointerLeave={({ pointerType }) => {
          // A finger leaves with every tap.
          if (pointerType === "mouse" && open) setState({ open, asking: false });
        }}
      >
        {actions.map((action) => (
          <TextTooltip key={action._tag} text={describe(action)}>
            <DropdownMenuItem onClick={() => select(action)}>
              {actionLabel(action)}
            </DropdownMenuItem>
          </TextTooltip>
        ))}
        {item !== null && (
          <GitHubItem href={item.url}>{runMenu.openOnGitHub(item.number)}</GitHubItem>
        )}
        {pullRequest !== null && (
          <GitHubItem href={pullRequest.url}>
            {runMenu.openPullRequest(pullRequest.number)}
          </GitHubItem>
        )}
        <DropdownMenuItem onClick={copy} closeOnClick={false}>
          {copied ? runMenu.copied : runMenu.copyRunId}
          {copied ? (
            <CheckIcon className="ml-auto text-run-succeeded" aria-hidden="true" />
          ) : (
            <span className="ml-auto pl-6 font-mono text-xs text-muted-foreground">
              {id.slice(0, 8)}
            </span>
          )}
        </DropdownMenuItem>
        {cancelable && (
          <>
            <DropdownMenuSeparator />
            <CancelItem
              asking={asking}
              focused={open && asking}
              ask={() => setState({ open, asking: true })}
              confirm={() => {
                setState({ open: false, asking });
                cancel();
              }}
            />
            <span role="status" className="sr-only">
              {asking ? runActionLabel.confirmCancel : ""}
            </span>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
