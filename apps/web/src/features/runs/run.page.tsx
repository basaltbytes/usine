import { useProjectLinks } from "~/hooks/use-project-links";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { RunId } from "@usine/core/run";
import { useRef, useState } from "react";
import { runDetailQuery } from "~/lib/runs/queries";
import { ErrorAlert } from "~/components/error-alert";
import { overviewQuery } from "~/lib/overview";
import {
  EditAndRetry,
  type EditIntent,
  editApplies,
} from "~/components/runs/intervention/edit-and-retry";
import { useEarlierTranscript } from "~/hooks/runs/transcript";
import { RunHeader } from "~/components/runs/header/header";
import { RepositoryReferences } from "~/components/references/scope";
import { RunWorkspace, type RunWorkspaceHandle } from "~/features/runs/components/workspace";

type RunPageProps = { readonly runId: RunId };

export const RunPage = ({ runId }: RunPageProps) => {
  const projectLinks = useProjectLinks();
  const { data: overview } = useSuspenseQuery(overviewQuery());
  const queryClient = useQueryClient();
  const detail = useSuspenseQuery(runDetailQuery(queryClient, runId));
  const earlier = useEarlierTranscript(runId);
  const [editing, setEditing] = useState<EditIntent | null>(null);
  const workspace = useRef<RunWorkspaceHandle>(null);
  const navigate = useNavigate();
  if (detail.isError)
    return <ErrorAlert className="m-4 max-w-3xl md:m-5" message={detail.error.message} />;
  const run = detail.data.run;
  const openRun = (opened: RunId) => {
    setEditing(null);
    void navigate({
      ...projectLinks.run(run.repository, opened),
    });
  };
  return (
    <RepositoryReferences repository={run.repository}>
      <main className="flex min-h-[36rem] flex-1 flex-col">
        <RunHeader
          detail={detail.data}
          overview={overview}
          placement="page"
          shared
          onEdit={setEditing}
          openRun={openRun}
          showTrigger={() => workspace.current?.showTrigger()}
        />
        {editing !== null && editApplies(run, editing) && (
          <EditAndRetry
            key={`${run.id}:${editing}`}
            run={run}
            intent={editing}
            close={() => setEditing(null)}
            openRun={openRun}
            className="m-4 max-w-2xl rounded-lg border p-4 md:mx-5"
          />
        )}
        <RunWorkspace
          ref={workspace}
          detail={detail.data}
          history={{
            cursors: detail.data.earlierTranscript,
            loading: earlier.isPending,
            error: earlier.isError ? earlier.error.message : null,
            load: (cursor) => earlier.mutate(cursor),
          }}
        />
      </main>
    </RepositoryReferences>
  );
};
