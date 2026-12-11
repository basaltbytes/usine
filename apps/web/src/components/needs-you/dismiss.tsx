import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type NeedView } from "@usine/api/needs";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { Button } from "~/components/ui/button";
import { api, rejectionMessage } from "~/lib/api";
import {
  attentionActionLabel,
  attentionActionProgress,
  attentionOverviewUnread,
} from "~/lib/needs-you/strings";
import { overviewQuery } from "~/lib/overview";

type DismissNeedProps = {
  readonly need: NeedView;
  readonly action: "dismissNeed" | "undoDismissNeed";
};

/**
 * Dismisses `need`, or undoes its dismissal, by the attention key that the server gave it. The
 * action stays pending until the overview is read again, so the entry moves with what the server
 * then allows for it. If that read fails, the error says that the change is saved.
 */
export const DismissNeed = ({ need, action }: DismissNeedProps) => {
  const queries = useQueryClient();
  const key = need.attention;
  const mutation = useMutation({
    mutationFn: async () => {
      await api((client) => client[action]({ payload: key }));
      await queries
        .refetchQueries({ queryKey: overviewQuery().queryKey }, { throwOnError: true })
        .catch((cause: unknown) => {
          throw new Error(attentionOverviewUnread[action](rejectionMessage(cause)));
        });
    },
  });
  if (!need.can[action].allowed) return null;
  return (
    <span className="flex flex-col items-end gap-1">
      {action === "dismissNeed" ? (
        <DropdownMenuItem
          className="w-full"
          closeOnClick={false}
          disabled={mutation.isPending}
          onClick={() => mutation.mutate()}
        >
          {mutation.isPending ? attentionActionProgress[action] : attentionActionLabel[action]}
        </DropdownMenuItem>
      ) : (
        <Button variant="ghost" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
          {mutation.isPending ? attentionActionProgress[action] : attentionActionLabel[action]}
        </Button>
      )}
      {mutation.isError && (
        <span role="alert" className="max-w-64 text-xs text-destructive wrap-anywhere">
          {mutation.error.message}
        </span>
      )}
    </span>
  );
};
