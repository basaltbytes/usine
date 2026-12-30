import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MergeMethod } from "@usine/core/merge";
import { type Message, plainText } from "@usine/core/message";
import type { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { Option, Schema } from "effect";
import { useState } from "react";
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
import {
  type MergeButtonProps,
  MergeControl,
  type MergeState,
} from "~/features/tasks/components/merge/control";
import type { MergeRefusal } from "~/features/tasks/components/merge/refusal-card";
import { mergeCheckQuery } from "~/features/tasks/queries";
import {
  mergeBranchDeleted,
  mergeCancel,
  mergeCheckFailed,
  mergeChecking,
  mergeConfirm,
  mergeConfirmDescription,
  mergeConfirmTitle,
  mergeHeadMovedDetail,
  mergeHeadMovedWhileConfirming,
  mergeMethodChangedDetail,
  mergeMethodChangedWhileConfirming,
  mergeNoHead,
} from "~/features/tasks/strings";
import { taskQuery } from "~/lib/tasks/queries";

const decodeRunId = Schema.decodeUnknownOption(RunId);

/** Merges the pull request at the head the page shows, after a confirmation. */
export const MergeButton = (props: MergeButtonProps) =>
  props.item.pullRequest === null ? (
    <MergeWithoutHead {...props} />
  ) : (
    <CheckedMerge {...props} head={props.item.pullRequest.head} />
  );

/** Nothing to merge until the task names the pull request's head, so a check reads the task. */
const MergeWithoutHead = (props: MergeButtonProps) => {
  const queryClient = useQueryClient();
  const { queryKey } = taskQuery(props.task.repository, props.task.number);
  const checking = useIsFetching({ queryKey }) > 0;
  const start = () => void queryClient.refetchQueries({ queryKey });
  return (
    <MergeControl
      {...props}
      state={{ kind: "refused", refusal: { reason: mergeNoHead }, recheck: { checking, start } }}
    />
  );
};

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

/** Returns the server's refusal, with the run that it names. */
const refusalOf = ({ data, message }: Message): MergeRefusal =>
  Option.match(decodeRunId(data["runId"]), {
    onNone: () => ({ reason: plainText(message) }),
    onSome: (run) => ({ reason: plainText(message), run }),
  });

/** A check of `head` that failed. */
type FailedCheck = { readonly head: CommitSha; readonly error: Error };

type CheckedMergeProps = MergeButtonProps & { readonly head: CommitSha };

/** Asks the server whether it would merge at `head`, and offers the merge only when it would. */
const CheckedMerge = ({ head, ...props }: CheckedMergeProps) => {
  const { task, item, merge } = props;
  const check = useQuery(mergeCheckQuery(task.repository, item.number, head));
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  // The query drops its error when it reads again, and the card shows it until the answer.
  const [failed, setFailed] = useState<FailedCheck | null>(null);
  if (check.isError && (failed?.error !== check.error || failed.head !== head))
    setFailed({ head, error: check.error });
  if (failed !== null && (check.isSuccess || failed.head !== head)) setFailed(null);
  const allowed = check.isSuccess && check.data.can.merge.allowed ? check.data.method : null;
  const offered = check.isPending ? undefined : allowed;
  const checked = confirmation === null ? null : afterCheck(confirmation, head, offered);
  if (checked !== confirmation) setConfirmation(checked);
  const close = () => {
    if (confirmation !== null) setConfirmation({ ...confirmation, state: { kind: "closed" } });
  };
  const state = (): MergeState => {
    const recheck = { checking: check.isFetching, start: () => void check.refetch() };
    if (!check.isSuccess)
      return failed === null
        ? { kind: "waiting", note: mergeChecking }
        : {
            kind: "refused",
            refusal: { reason: mergeCheckFailed, detail: failed.error.message },
            recheck,
          };
    const { can, method } = check.data;
    if (!can.merge.allowed)
      return { kind: "refused", refusal: refusalOf(can.merge.reason), recheck };
    if (method === null) return { kind: "waiting" };
    return {
      kind: "ready",
      change: changeNote(confirmation?.state),
      open: () => setConfirmation({ title: item.title, head, method, state: { kind: "open" } }),
    };
  };
  return (
    <>
      <MergeControl {...props} state={state()} />
      {/* The dialog keeps what the member read, also while it closes. */}
      {confirmation !== null && (
        <AlertDialog
          open={confirmation.state.kind === "open"}
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{mergeConfirmTitle(item.number)}</AlertDialogTitle>
              <AlertDialogDescription>
                {mergeConfirmDescription(
                  item.number,
                  confirmation.title,
                  confirmation.method,
                  confirmation.head,
                )}{" "}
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
                    head: confirmation.head,
                    method: confirmation.method,
                  });
                }}
              >
                {mergeConfirm}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
};
