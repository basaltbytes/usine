import { GitMergeIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { MergeMethod } from "@usine/core/merge";
import type { CommitSha } from "@usine/core/repository";
import type { TaskItemView, TaskPageView } from "@usine/api/task";
import { useId, useState } from "react";
import { CommandButton } from "~/components/command-palette/button";
import { TextTooltip } from "~/components/text-tooltip";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import type { MergePullRequest } from "~/features/tasks/hooks/merge";
import { mergeCheckQuery } from "~/features/tasks/queries";
import {
  mergeBranchDeleted,
  mergeCancel,
  mergeCheckFailed,
  mergeChecking,
  mergeCommand,
  mergeConfirm,
  mergeConfirmDescription,
  mergeConfirmTitle,
  mergeHeadMovedDetail,
  mergeHeadMovedWhileConfirming,
  mergeLabel,
  mergeMethodChangedDetail,
  mergeMethodChangedWhileConfirming,
  mergeNoHead,
  merging,
} from "~/features/tasks/strings";

type MergeButtonProps = {
  readonly task: TaskPageView;
  /** An open pull request of the task. */
  readonly item: TaskItemView;
  /** Whether the task has other open pull requests, so the label names this one. */
  readonly several: boolean;
  readonly merge: MergePullRequest;
};

/** Merges the pull request at the head the page shows, after a confirmation. */
export const MergeButton = ({ task, item, several, merge }: MergeButtonProps) =>
  item.pullRequest === null ? (
    <MergeControl item={item} several={several} merge={merge} note={mergeNoHead} />
  ) : (
    <CheckedMerge
      task={task}
      item={item}
      head={item.pullRequest.head}
      several={several}
      merge={merge}
    />
  );

/**
 * Where the confirmation is. `head-moved` and `method-changed` closed it, and the header shows them
 * until a later check supersedes them.
 */
type ConfirmationState =
  | { readonly kind: "open" }
  | { readonly kind: "closed" }
  | { readonly kind: "head-moved"; readonly head: CommitSha }
  | { readonly kind: "method-changed"; readonly method: MergeMethod };

/** The merge as the dialog described it when the member opened it. */
type Confirmation = {
  readonly title: string;
  readonly head: CommitSha;
  readonly method: MergeMethod;
  readonly state: ConfirmationState;
};

/**
 * Returns `confirmation` as the check at `head` leaves it, or null when nothing of it still applies.
 * `offered` is the method of an allowed merge, null for a refusal or an error, and undefined while
 * the check loads.
 */
const afterCheck = (
  confirmation: Confirmation,
  head: CommitSha,
  offered: MergeMethod | null | undefined,
): Confirmation | null => {
  const { state } = confirmation;
  switch (state.kind) {
    case "closed":
      return confirmation;
    case "open":
      if (head !== confirmation.head)
        return { ...confirmation, state: { kind: "head-moved", head } };
      if (offered === confirmation.method) return confirmation;
      return offered === null || offered === undefined
        ? null
        : { ...confirmation, state: { kind: "method-changed", method: offered } };
    case "head-moved":
      return state.head === head && offered !== null ? confirmation : null;
    case "method-changed":
      return confirmation.head === head && state.method === offered ? confirmation : null;
  }
};

/** Returns the header's note about what closed the confirmation, if a check did. */
const changeNote = (state: ConfirmationState | undefined) => {
  switch (state?.kind) {
    case "head-moved":
      return { note: mergeHeadMovedWhileConfirming(state.head), detail: mergeHeadMovedDetail };
    case "method-changed":
      return {
        note: mergeMethodChangedWhileConfirming(state.method),
        detail: mergeMethodChangedDetail,
      };
    default:
      return undefined;
  }
};

type CheckedMergeProps = MergeButtonProps & { readonly head: CommitSha };

/** Asks the server whether it would merge at `head`, and offers the merge only when it would. */
const CheckedMerge = ({ task, item, head, several, merge }: CheckedMergeProps) => {
  const check = useQuery(mergeCheckQuery(task.repository, item.number, head));
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const allowed = check.isSuccess && check.data.can.merge.allowed ? check.data.method : null;
  const offered = check.isPending ? undefined : allowed;
  const checked = confirmation === null ? null : afterCheck(confirmation, head, offered);
  if (checked !== confirmation) setConfirmation(checked);
  if (check.isPending)
    return <MergeControl item={item} several={several} merge={merge} note={mergeChecking} />;
  if (check.isError)
    return (
      <MergeControl
        item={item}
        several={several}
        merge={merge}
        note={mergeCheckFailed}
        detail={check.error.message}
      />
    );
  const { can, method } = check.data;
  if (!can.merge.allowed || method === null)
    return (
      <MergeControl
        item={item}
        several={several}
        merge={merge}
        note={can.merge.allowed ? undefined : can.merge.reason.message}
      />
    );
  // The dialog keeps what the member read, also while it closes.
  const shown = confirmation ?? { title: item.title, head, method };
  const change = changeNote(confirmation?.state);
  const close = () => {
    if (confirmation !== null) setConfirmation({ ...confirmation, state: { kind: "closed" } });
  };
  return (
    <>
      <MergeControl
        item={item}
        several={several}
        merge={merge}
        note={change?.note}
        detail={change?.detail}
        open={() => setConfirmation({ title: item.title, head, method, state: { kind: "open" } })}
      />
      <AlertDialog
        open={confirmation?.state.kind === "open"}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{mergeConfirmTitle(item.number)}</AlertDialogTitle>
            <AlertDialogDescription>
              {mergeConfirmDescription(item.number, shown.title, shown.method, shown.head)}{" "}
              {mergeBranchDeleted}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{mergeCancel}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                close();
                merge.mutate({
                  pullRequest: item.number,
                  head: shown.head,
                  method: shown.method,
                });
              }}
            >
              {mergeConfirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

type MergeControlProps = {
  readonly item: TaskItemView;
  readonly several: boolean;
  readonly merge: MergePullRequest;
  /** Why the button is off, or what changed, as a fragment; `open` enables the button. */
  readonly note?: string | undefined;
  /** The tooltip of `note`, such as the refusal as one sentence. */
  readonly detail?: string | undefined;
  readonly open?: () => void;
};

/** The Merge button, with the reason it is off before it, or the merge's progress instead. */
const MergeControl = ({ item, several, merge, note, detail, open }: MergeControlProps) => {
  const noteId = useId();
  if (merge.isPending && merge.variables.pullRequest === item.number)
    return (
      <span role="status" className="text-xs text-muted-foreground">
        {merging(item.number)}
      </span>
    );
  return (
    <span className="flex items-center gap-2">
      {note !== undefined && (
        <TextTooltip text={detail}>
          <span id={noteId} className="text-xs text-muted-foreground">
            {note}
          </span>
        </TextTooltip>
      )}
      <CommandButton
        command={mergeCommand(item.number)}
        disabled={open === undefined || merge.isPending}
        aria-describedby={note === undefined ? undefined : noteId}
        onClick={open}
      >
        <GitMergeIcon data-icon="inline-start" aria-hidden="true" />
        {mergeLabel(item.number, several)}
      </CommandButton>
    </span>
  );
};
