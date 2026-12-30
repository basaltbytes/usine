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

/**
 * The refusal that the card keeps until the check of the head answers: the error of the last check
 * at `head`, or the missing head, for which `head` is null.
 */
type KeptRefusal = { readonly head: CommitSha | null; readonly refusal: MergeRefusal };

const noHead: KeptRefusal = { head: null, refusal: { reason: mergeNoHead } };

/**
 * Merges the pull request at the head the page shows, after a confirmation. Asks the server whether
 * it would merge there, and offers the merge only when it would. Without a head, a check reads the
 * task, which names it.
 */
export const MergeButton = (props: MergeButtonProps) => {
  const { task, item, merge } = props;
  const head = item.pullRequest?.head ?? null;
  const queryClient = useQueryClient();
  const { queryKey } = taskQuery(task.repository, task.number);
  const readingTask = useIsFetching({ queryKey }) > 0;
  const check = useQuery(mergeCheckQuery(task.repository, item.number, head));
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [kept, setKept] = useState<KeptRefusal | null>(null);
  const keep = (): KeptRefusal | null => {
    if (head === null) return noHead;
    if (check.isSuccess) return null;
    if (check.isError) {
      const detail = check.error.message;
      return kept?.head === head && kept.refusal.detail === detail
        ? kept
        : { head, refusal: { reason: mergeCheckFailed, detail } };
    }
    return kept?.head === null || kept?.head === head ? kept : null;
  };
  const refusal = keep();
  if (refusal !== kept) setKept(refusal);
  const allowed = check.isSuccess && check.data.can.merge.allowed ? check.data.method : null;
  const offered = check.isPending ? undefined : allowed;
  const checked =
    confirmation === null || head === null ? null : afterCheck(confirmation, head, offered);
  if (checked !== confirmation) setConfirmation(checked);
  const close = () => {
    if (confirmation !== null) setConfirmation({ ...confirmation, state: { kind: "closed" } });
  };
  const recheck =
    head === null
      ? {
          checking: readingTask,
          start: () => void queryClient.refetchQueries({ queryKey }),
        }
      : { checking: check.isFetching, start: () => void check.refetch() };
  const state = (): MergeState => {
    if (refusal !== null) return { kind: "refused", refusal: refusal.refusal, recheck };
    if (head === null || !check.isSuccess) return { kind: "waiting", note: mergeChecking };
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
