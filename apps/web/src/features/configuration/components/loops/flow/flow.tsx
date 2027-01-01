import { useQueries, useQuery } from "@tanstack/react-query";
import type { ShouldBlockFn } from "@tanstack/react-router";
import { ReactFlowProvider } from "@xyflow/react";
import type { Project } from "@usine/core/project";
import type { ConfigurationView } from "@usine/api/configuration";
import { Option, Result } from "effect";
import { CommandButton } from "~/components/command-palette/button";
import { ErrorAlert } from "~/components/error-alert";
import { Skeleton } from "~/components/ui/skeleton";
import { ListEmpty } from "~/features/configuration/components/list-empty";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { useLoopDrafts } from "~/features/configuration/hooks/loop-drafts";
import { enteredLoop, type StoredLoop } from "~/features/configuration/lib/flow/drafts";
import { entityKey } from "~/features/configuration/lib/entities";
import {
  labelRow,
  labelUsage,
  projectLoops,
  projectQuarantined,
  usageLoops,
} from "~/features/configuration/lib/flow/graph";
import { declaredAfter } from "~/features/configuration/lib/flow/label/drafts";
import { readDeclarations } from "~/features/configuration/lib/flow/label/store";
import {
  readLanes,
  withoutLaneLabel,
  type FlowLane,
} from "~/features/configuration/lib/flow/lanes";
import { drawsLabels, readFlowLoop } from "~/features/configuration/lib/flow/model";
import { entityQuery } from "~/features/configuration/queries";
import { flowCopy } from "~/features/configuration/strings";
import { navigationCopy } from "~/lib/configuration/strings";
import { rejectionMessage } from "~/lib/api";
import { useStreams } from "~/lib/configuration/capabilities";
import { LoopsViewSwitch } from "~/features/configuration/components/loops/view-switch";
import { LeaveGuard } from "~/features/configuration/components/leave-guard";
import type { PauseLoop } from "~/features/configuration/components/loops/list";
import { stringValue } from "~/features/configuration/lib/forms";
import { objectValue } from "~/lib/configuration/json";
import type { FlowAgent, LabelEditor, ShownLoop } from "./context";
import { DeletedLoops, DraftFailures } from "./failures";
import { LoopStrip, QuarantinedStrip, type QuarantinedNode } from "./strips";
import { FlowWorkspace } from "./workspace";

/** The route of the Loops page, which the Flow view is on. */
const loopsRoute = "/projects/$project/loops/";

/**
 * Returns whether a navigation drops the Flow view's drafts: to another page, the List view, or
 * another project. One that stays on the view, such as one that opens a run, keeps them.
 */
const leavesFlow: ShouldBlockFn = ({ current, next }) =>
  current.routeId !== loopsRoute ||
  next.routeId !== loopsRoute ||
  current.search.view !== next.search.view ||
  current.params.project !== next.params.project;

type LoopsFlowProps = {
  readonly configuration: ConfigurationView;
  /** The project of the page. */
  readonly project: Project;
  /** The pause action, or `null` where operator actions are unavailable. */
  readonly pause: PauseLoop | null;
};

/**
 * The Flow view of the Loops page for one project: every label change of its loops as lines from
 * the loops to the labels, with draft edits of the loops, the labels, and the project's lanes that
 * Save writes entity by entity.
 */
export const LoopsFlow = ({ configuration, project, pause }: LoopsFlowProps) => {
  const streams = useStreams();
  const inProject = projectLoops(configuration, project);
  const reads = useQueries({
    queries: inProject.map(({ name }) => entityQuery(entityKey("loop", name))),
  });
  // The project's lanes are what a label's lane changes. A member who may replace the project
  // edits its loops, labels, and lanes in the Flow view.
  const projectRead = useQuery(entityQuery(entityKey("project", project.id)));
  const canEdit = projectRead.data?.can.replaceConfigurationEntity.allowed === true;
  const stored = inProject.flatMap(
    (view, index): ReadonlyArray<StoredLoop & { readonly view: typeof view }> => {
      const read = reads[index]?.data;
      if (read === undefined) return [];
      const loop = readFlowLoop(read.value, streams);
      return Result.isSuccess(loop) ? [{ read, loop: loop.success, view }] : [];
    },
  );
  const drafts = useLoopDrafts(project.id, configuration, stored);
  const unreadable = inProject.flatMap((view, index): ReadonlyArray<QuarantinedNode> => {
    const query = reads[index];
    if (query?.isError === true)
      return [{ name: view.name, message: rejectionMessage(query.error) }];
    const loop = query?.data === undefined ? undefined : readFlowLoop(query.data.value, streams);
    return loop !== undefined && Result.isFailure(loop)
      ? [{ name: view.name, message: loop.failure }]
      : [];
  });
  const quarantined = [
    ...projectQuarantined(configuration, project).map(({ name, error }) => ({
      name,
      message: error.message,
    })),
    ...unreadable,
  ];
  const loading = reads.some(({ isPending }) => isPending) || projectRead.isPending;
  const editable = canEdit && !drafts.saving;
  const agent = (name: string): FlowAgent => ({
    name,
    brain: configuration.agents.find((entry) => entry.name === name) ?? null,
  });
  const shown = stored.map(({ read, loop, view }): ShownLoop => {
    const draft = drafts.drafts.get(loop.name);
    const value = draft?.value ?? objectValue(read.value);
    return {
      loop: draft?.loop ?? loop,
      value,
      read: draft?.read ?? read,
      agent: agent(stringValue(value.agent) || view.agent),
      paused: view.paused,
      changed: draft !== undefined,
    };
  });
  const storedLabels = readDeclarations(project);
  const declared = declaredAfter(storedLabels, drafts.labels);
  const lanes: ReadonlyArray<FlowLane> =
    drafts.lanes?.lanes ??
    (projectRead.data === undefined
      ? undefined
      : Option.getOrUndefined(readLanes(projectRead.data.value))) ??
    project.lanes;
  const flowLoops = shown.map(({ loop }) => loop);
  const enteredLoops = flowLoops.map((loop) => {
    const draft = drafts.entered.get(loop.name);
    return draft === undefined ? loop : enteredLoop(draft, streams);
  });
  // A loop with a draft stays on the canvas, so that its drawer stays open and its row shows a failed
  // save, also after an edit that takes its last label out.
  const drawn = shown.filter(({ loop, changed }) => changed || drawsLabels(loop));
  const undrawn = stored
    .filter(({ loop }) => !drawn.some((entry) => entry.loop.name === loop.name))
    .map(({ loop: { name, stream, kind }, view: { paused } }) => ({ name, stream, kind, paused }));
  const schedules = undrawn.filter(({ stream }) => stream === "schedule");
  const others = undrawn.filter(({ stream }) => stream !== "schedule");
  // The canvas is also where a project declares the first label of its issue loops.
  const canvas = drawn.length > 0 || flowLoops.some(({ kind }) => kind !== null);
  const row = labelRow({ lanes }, declared, flowLoops);
  const empty = inProject.length === 0 && quarantined.length === 0;
  const failures = new Map(
    [...drafts.drafts].flatMap(([name, draft]) =>
      draft.failure === null ? [] : [[name, draft.failure] as const],
    ),
  );
  const changes = drafts.counts.loops + drafts.counts.labels + drafts.counts.lanes;
  const read = projectRead.data;
  const labelEditor: LabelEditor | null =
    !editable || read === undefined
      ? null
      : {
          project: project.id,
          stored: storedLabels,
          declared,
          lanes,
          loops: flowLoops,
          apply: (from, fields, next) => {
            drafts.editLabel(storedLabels, from, fields);
            // A new name changes every loop of the project that uses the label, as drafts.
            if (from !== null && from !== fields.name)
              for (const name of usageLoops(labelUsage(from, enteredLoops))) {
                const loop = stored.find((entry) => entry.loop.name === name);
                if (loop !== undefined)
                  drafts.edit(loop, {
                    _tag: "Labels",
                    edit: { _tag: "RenameLabel", from, to: fields.name },
                  });
              }
            drafts.editLanes(read, next);
          },
          remove: (name) => {
            drafts.editLabel(storedLabels, name, null);
            drafts.editLanes(read, withoutLaneLabel(lanes, name));
          },
        };
  return (
    <ConfigurationPage
      title={navigationCopy.loops}
      createKind="loop"
      project={project.id}
      empty={empty}
      stickyHeader
      actions={
        <>
          {(drafts.summary !== null || (canEdit && changes > 0)) && (
            <span role="status" className="text-sm text-muted-foreground">
              {drafts.summary ?? flowCopy.unsaved}
            </span>
          )}
          {canEdit && changes > 0 && (
            <>
              <CommandButton
                command={flowCopy.save}
                disabled={!drafts.canSave}
                onClick={drafts.save}
              >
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
          <LoopsViewSwitch project={project.id} view="flow" />
        </>
      }
    >
      <DeletedLoops loops={drafts.deleted} discard={drafts.discardLoop} saving={drafts.saving} />
      <DraftFailures
        labels={drafts.labels}
        lanes={drafts.lanes}
        reloadLabel={drafts.reloadLabel}
        reloadLanes={drafts.reloadLanes}
        saving={drafts.saving}
      />
      <LeaveGuard unsaved={changes > 0} drops={leavesFlow} />
      {projectRead.isError && <ErrorAlert message={rejectionMessage(projectRead.error)} />}
      {drafts.error !== null && <ErrorAlert message={rejectionMessage(drafts.error)} />}
      {empty ? (
        <ListEmpty {...flowCopy.noLoops} />
      ) : loading ? (
        <Skeleton className="h-112 w-full" />
      ) : (
        <div className="flex min-w-0 flex-col gap-8">
          {canvas && (
            <ReactFlowProvider>
              <FlowWorkspace
                row={row}
                loops={drawn}
                declared={declared.map(({ name }) => name)}
                editable={editable}
                labelEditor={labelEditor}
                failures={failures}
                edit={(name, edit) => {
                  const loop = stored.find((entry) => entry.loop.name === name);
                  if (loop !== undefined) drafts.edit(loop, { _tag: "Labels", edit });
                }}
                setField={(name, path, value) => {
                  const loop = stored.find((entry) => entry.loop.name === name);
                  if (loop !== undefined) drafts.edit(loop, { _tag: "Field", path, value });
                }}
                reload={drafts.reload}
                roster={configuration.agents.map(({ name }) => agent(name))}
                fixLoops={flowLoops.filter(({ kind }) => kind === "pr").map(({ name }) => name)}
                pause={pause}
              />
            </ReactFlowProvider>
          )}
          {schedules.length > 0 && (
            <LoopStrip project={project.id} loops={schedules} heading={flowCopy.schedules} />
          )}
          {others.length > 0 && <LoopStrip project={project.id} loops={others} />}
          {quarantined.length > 0 && <QuarantinedStrip project={project.id} loops={quarantined} />}
        </div>
      )}
    </ConfigurationPage>
  );
};
