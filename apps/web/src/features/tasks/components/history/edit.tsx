import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { RunId } from "@usine/core/run";
import { EditAndRetry, type EditIntent } from "~/components/runs/intervention/edit-and-retry";
import { loadingRunEdit } from "~/features/tasks/strings";
import { rejectionMessage } from "~/lib/api";
import { runDetailQuery } from "~/lib/runs/queries";

type RunEditProps = {
  readonly runId: RunId;
  readonly intent: EditIntent;
  readonly close: () => void;
  readonly openRun: (runId: RunId) => void;
};

/** Reads the run's prompt and agent from its detail, then shows the edit form. */
export const RunEdit = ({ runId, intent, close, openRun }: RunEditProps) => {
  const queryClient = useQueryClient();
  const detail = useQuery(runDetailQuery(queryClient, runId));
  if (detail.isPending) return <p className="text-xs text-muted-foreground">{loadingRunEdit}</p>;
  if (detail.isError)
    return <p className="text-xs text-destructive">{rejectionMessage(detail.error)}</p>;
  return (
    <EditAndRetry
      run={detail.data.run}
      intent={intent}
      close={close}
      openRun={openRun}
      className="max-w-2xl rounded-lg border p-4"
    />
  );
};
