import { GitMergeIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { CommitSha } from "@usine/core/repository";
import type { TaskItemView, TaskView } from "@usine/orchestrator/operator";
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
  mergeNoHead,
  mergeNoMethod,
  mergeRefusalLabel,
  merging,
} from "~/features/tasks/strings";

type MergeButtonProps = {
  readonly task: TaskView;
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

type CheckedMergeProps = MergeButtonProps & { readonly head: CommitSha };

/** Asks the server whether it would merge at `head`, and offers the merge only when it would. */
const CheckedMerge = ({ task, item, head, several, merge }: CheckedMergeProps) => {
  const check = useQuery(mergeCheckQuery(task.repository, item.number, head));
  // The head that the open confirmation names; a refetch with a new head closes it.
  const [confirming, setConfirming] = useState<CommitSha | null>(null);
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
  const { refusal, reason, method } = check.data;
  if (refusal !== null)
    return (
      <MergeControl
        item={item}
        several={several}
        merge={merge}
        note={mergeRefusalLabel(refusal)}
        detail={reason ?? undefined}
      />
    );
  if (method === null)
    return <MergeControl item={item} several={several} merge={merge} note={mergeNoMethod} />;
  const moved = confirming !== null && confirming !== head;
  return (
    <>
      <MergeControl
        item={item}
        several={several}
        merge={merge}
        note={moved ? mergeHeadMovedWhileConfirming(head) : undefined}
        detail={moved ? mergeHeadMovedDetail : undefined}
        open={() => setConfirming(head)}
      />
      <AlertDialog
        open={confirming === head}
        onOpenChange={(open) => setConfirming(open ? head : null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{mergeConfirmTitle(item.number)}</AlertDialogTitle>
            <AlertDialogDescription>
              {mergeConfirmDescription(item.number, item.title, method, head)} {mergeBranchDeleted}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{mergeCancel}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(null);
                merge.mutate({ pullRequest: item.number, head });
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
