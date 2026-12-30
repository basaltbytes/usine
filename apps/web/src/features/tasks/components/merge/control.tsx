import { GitMergeIcon } from "@phosphor-icons/react";
import type { ProjectId } from "@usine/core/project";
import type { TaskItemView, TaskPageView } from "@usine/api/task";
import { useId, useState } from "react";
import { CommandButton } from "~/components/command-palette/button";
import { TextTooltip } from "~/components/text-tooltip";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import {
  type MergeRecheck,
  type MergeRefusal,
  RefusalCard,
} from "~/features/tasks/components/merge/refusal-card";
import type { MergePullRequest } from "~/features/tasks/hooks/merge";
import { mergeCommand, mergeLabel, merging } from "~/features/tasks/strings";

export type MergeButtonProps = {
  readonly project: ProjectId;
  readonly task: TaskPageView;
  /** An open pull request of the task. */
  readonly item: TaskItemView;
  /** Whether the task has other open pull requests, so the label names this one. */
  readonly several: boolean;
  readonly merge: MergePullRequest;
};

/** What the Merge button does now. */
export type MergeState =
  /** Nothing yet; `note` says what it waits for. */
  | { readonly kind: "waiting"; readonly note?: string }
  | { readonly kind: "refused"; readonly refusal: MergeRefusal; readonly recheck: MergeRecheck }
  | {
      readonly kind: "ready";
      readonly open: () => void;
      /** What changed while the member confirmed, as a fragment, and as a sentence. */
      readonly change?: { readonly note: string; readonly detail: string } | undefined;
    };

type MergeControlProps = MergeButtonProps & { readonly state: MergeState };

/**
 * The Merge button, or the merge's progress instead. A refused merge greys the button, which opens
 * a card with the reason on hover, on keyboard focus, and on a press.
 */
export const MergeControl = ({ project, task, item, several, merge, state }: MergeControlProps) => {
  const noteId = useId();
  const [open, setOpen] = useState(false);
  const refused = state.kind === "refused" ? state : undefined;
  // A later refusal doesn't open the card by itself.
  if (open && refused === undefined) setOpen(false);
  if (merge.isPending && merge.variables.pullRequest === item.number)
    return (
      <span role="status" className="text-xs text-muted-foreground">
        {merging(item.number)}
      </span>
    );
  const change = state.kind === "ready" ? state.change : undefined;
  const note = state.kind === "waiting" ? state.note : change?.note;
  const disabled = state.kind === "waiting" || (state.kind === "ready" && merge.isPending);
  return (
    <span className="flex items-center gap-2">
      {note !== undefined && (
        <TextTooltip text={change?.detail}>
          <span id={noteId} className="text-xs text-muted-foreground">
            {note}
          </span>
        </TextTooltip>
      )}
      {/* The button stays the same element in every state, so it keeps the focus or gets it back. */}
      <Popover
        open={open && refused !== undefined}
        onOpenChange={(next, details) => {
          // A press opens the card, and never closes it under the pointer that opened it.
          if (refused === undefined || (!next && details.reason === "trigger-press"))
            details.cancel();
          else setOpen(next);
        }}
      >
        <PopoverTrigger
          openOnHover={refused !== undefined}
          delay={100}
          closeDelay={120}
          disabled={disabled}
          render={
            <CommandButton
              command={mergeCommand(item.number)}
              disabled={disabled}
              aria-disabled={refused === undefined ? undefined : true}
            />
          }
          aria-describedby={note === undefined ? undefined : noteId}
          aria-description={refused?.refusal.reason}
          onClick={state.kind === "ready" ? state.open : undefined}
          onKeyUp={({ key }) => {
            // Tab brought the focus here. Escape gives it back without opening the card again.
            if (key === "Tab" && refused !== undefined) setOpen(true);
          }}
        >
          <GitMergeIcon data-icon="inline-start" aria-hidden="true" />
          {mergeLabel(item.number, several)}
        </PopoverTrigger>
        {/* Mounted in every state: Base UI shows it again if it unmounts before it has closed. */}
        <PopoverContent
          variant="detail"
          align="end"
          initialFocus={false}
          aria-label={mergeCommand(item.number)}
          className={refused === undefined ? "hidden" : undefined}
        >
          {refused !== undefined && (
            <RefusalCard
              project={project}
              task={task}
              refusal={refused.refusal}
              recheck={refused.recheck}
            />
          )}
        </PopoverContent>
      </Popover>
    </span>
  );
};
