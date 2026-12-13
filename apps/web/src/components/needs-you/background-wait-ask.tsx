import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BackgroundWaitNeed } from "@usine/api/needs";
import { SessionIntervention } from "@usine/api/run";
import { ReturnAnswer } from "@usine/core/attempt/channel";
import type { ReactNode } from "react";
import { CommandButton } from "~/components/command-palette/button";
import { useOpenRun } from "~/hooks/use-open-run";
import { api } from "~/lib/api";
import { returnAnswerLabel } from "~/lib/needs-you/strings";
import { attentionQuery } from "~/lib/overview";
import { runDetailKey } from "~/lib/runs/queries";
import { NeedItem } from "./need-item";

type BackgroundWaitAskProps = {
  readonly need: BackgroundWaitNeed;
  readonly dismiss: ReactNode;
};

export const BackgroundWaitAsk = ({ need, dismiss }: BackgroundWaitAskProps) => {
  const { runId, attemptId, target } = need;
  const openRun = useOpenRun();
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: () =>
      api((operator) =>
        operator.intervene({
          params: { runId },
          payload: SessionIntervention.make({ attemptId, target, action: ReturnAnswer.make() }),
        }),
      ),
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: attentionQuery().queryKey }),
        client.invalidateQueries({ queryKey: runDetailKey(runId) }),
      ]);
    },
  });
  return (
    <NeedItem
      need={need}
      description="wrap"
      dismiss={dismiss}
      open={() => openRun(runId)}
      error={mutation.error?.message ?? null}
      actions={
        need.can.intervene.allowed ? (
          <CommandButton
            command={`${returnAnswerLabel} · ${need.loop} · ${need.sessionId}`}
            variant="outline"
            disabled={mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {returnAnswerLabel}
          </CommandButton>
        ) : undefined
      }
    />
  );
};
