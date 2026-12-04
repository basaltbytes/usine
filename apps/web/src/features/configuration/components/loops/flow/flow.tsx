import { useQueries } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ReactFlowProvider } from "@xyflow/react";
import type { ProjectId } from "@usine/core/project";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { Result } from "effect";
import { CommandButton } from "~/components/command-palette/button";
import { ErrorAlert } from "~/components/error-alert";
import { Label } from "~/components/ui/label";
import { NativeSelect } from "~/components/ui/native-select";
import { Skeleton } from "~/components/ui/skeleton";
import { ListEmpty } from "~/features/configuration/components/list-empty";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { useLoopDrafts } from "~/features/configuration/hooks/loop-drafts";
import type { StoredLoop } from "~/features/configuration/lib/flow/drafts";
import { entityKey } from "~/features/configuration/lib/entities";
import {
  flowProject,
  labelRow,
  projectLoops,
  projectQuarantined,
} from "~/features/configuration/lib/flow/graph";
import { readFlowLoop } from "~/features/configuration/lib/flow/model";
import { entityQuery } from "~/features/configuration/queries";
import { flowCopy, loopCounts } from "~/features/configuration/strings";
import { rejectionMessage } from "~/lib/api";
import { useCan } from "~/lib/permissions";
import { LoopsViewSwitch } from "~/features/configuration/components/loops/view-switch";
import { QuarantinedStrip, ScheduleStrip, type QuarantinedNode } from "./strips";
import { FlowWorkspace } from "./workspace";

type LoopsFlowProps = {
  readonly configuration: ConfigurationView;
  readonly project: ProjectId | undefined;
};

/**
 * The Flow view of the Loops page for one project: every label change of its loops as lines from
 * the loops to the labels, with draft edits that Save writes loop by loop.
 */
export const LoopsFlow = ({ configuration, project: requested }: LoopsFlowProps) => {
  const navigate = useNavigate();
  const project = flowProject(configuration, requested);
  const canEdit = useCan("maintain", project?.id);
  const drafts = useLoopDrafts();
  const inProject = project === undefined ? [] : projectLoops(configuration, project);
  const items = inProject.filter(({ stream }) => stream !== "schedule");
  const reads = useQueries({
    queries: items.map(({ name }) => entityQuery(entityKey("loop", name))),
  });
  const stored = items.flatMap(
    (view, index): ReadonlyArray<StoredLoop & { readonly view: typeof view }> => {
      const read = reads[index]?.data;
      if (read === undefined) return [];
      const loop = readFlowLoop(read.value);
      return Result.isSuccess(loop) && loop.success !== null
        ? [{ read, loop: loop.success, view }]
        : [];
    },
  );
  const unreadable = items.flatMap((view, index): ReadonlyArray<QuarantinedNode> => {
    const query = reads[index];
    if (query?.isError === true)
      return [{ name: view.name, message: rejectionMessage(query.error) }];
    const loop = query?.data === undefined ? undefined : readFlowLoop(query.data.value);
    return loop !== undefined && Result.isFailure(loop)
      ? [{ name: view.name, message: loop.failure }]
      : [];
  });
  const quarantined = [
    ...(project === undefined ? [] : projectQuarantined(configuration, project)).map(
      ({ name, error }) => ({ name, message: error.message }),
    ),
    ...unreadable,
  ];
  const loading = reads.some(({ isPending }) => isPending);
  const editable = canEdit && !drafts.saving;
  const shown = stored.map(({ read, loop, view }) => {
    const draft = drafts.drafts.get(loop.name);
    return {
      loop: draft?.loop ?? loop,
      read: draft?.read ?? read,
      agent: view.agent,
      paused: view.paused,
      changed: draft !== undefined,
    };
  });
  const row =
    project === undefined
      ? []
      : labelRow(
          project,
          configuration.labels,
          shown.map(({ loop }) => loop),
        );
  const empty = inProject.length === 0 && quarantined.length === 0;
  const failures = new Map(
    [...drafts.drafts].flatMap(([name, draft]) =>
      draft.failure === null ? [] : [[name, draft.failure] as const],
    ),
  );
  return (
    <ConfigurationPage
      title="Loops"
      createKind="loop"
      empty={empty}
      counts={loopCounts(configuration)}
      actions={
        <>
          <LoopsViewSwitch view="flow" />
          {canEdit && drafts.drafts.size > 0 && (
            <>
              <span className="text-sm text-muted-foreground tabular-nums">
                {flowCopy.changed(drafts.drafts.size)}
              </span>
              <CommandButton command={flowCopy.save} disabled={drafts.saving} onClick={drafts.save}>
                {drafts.saving ? flowCopy.saving : flowCopy.save}
              </CommandButton>
              <CommandButton
                command={flowCopy.discard}
                variant="ghost"
                disabled={drafts.saving}
                onClick={drafts.discard}
              >
                {flowCopy.discard}
              </CommandButton>
            </>
          )}
        </>
      }
    >
      <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
        <Label className="flex flex-col items-start">
          {flowCopy.project}
          {/* Drafts belong to this project's loops: Save or Discard them before choosing another. */}
          <NativeSelect
            value={project?.id ?? ""}
            disabled={drafts.drafts.size > 0}
            onChange={(event) =>
              void navigate({
                to: "/configuration/loops",
                search: { view: "flow", project: event.target.value },
              })
            }
          >
            {configuration.projects.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </NativeSelect>
        </Label>
        {drafts.summary !== null && (
          <p role="status" className="text-sm text-muted-foreground">
            {drafts.summary}
          </p>
        )}
      </div>
      {drafts.error !== null && <ErrorAlert message={rejectionMessage(drafts.error)} />}
      {empty ? (
        <ListEmpty {...flowCopy.noLoops} />
      ) : loading ? (
        <Skeleton className="h-112 w-full" />
      ) : (
        <div className="flex min-w-0 flex-col gap-8">
          {stored.length > 0 && (
            <ReactFlowProvider>
              <FlowWorkspace
                row={row}
                loops={shown}
                declared={configuration.labels.map(({ name }) => name)}
                editable={editable}
                failures={failures}
                edit={(name, change) => {
                  const loop = stored.find((entry) => entry.loop.name === name);
                  if (loop !== undefined) drafts.edit(loop, change);
                }}
                reload={drafts.reload}
              />
            </ReactFlowProvider>
          )}
          {inProject.some(({ stream }) => stream === "schedule") && (
            <ScheduleStrip
              loops={inProject
                .filter(({ stream }) => stream === "schedule")
                .map(({ name }) => name)}
            />
          )}
          {quarantined.length > 0 && <QuarantinedStrip loops={quarantined} />}
        </div>
      )}
    </ConfigurationPage>
  );
};
