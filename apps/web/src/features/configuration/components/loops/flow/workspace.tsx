import type { LoopName } from "@usine/core/loop";
import type { Schema } from "effect";
import { useRef, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import {
  labelItems,
  labelNote,
  layoutLoops,
  nodeRows,
  otherStartLabels,
  type FlowLabel,
  type RowKey,
} from "~/features/configuration/lib/flow/graph";
import { labelSlot, layoutFlow } from "~/features/configuration/lib/flow/layout";
import type { LoopEdit } from "~/features/configuration/lib/flow/edits";
import { lines, starts, type Labels } from "~/features/configuration/lib/flow/model";
import type { DraftFailure } from "~/features/configuration/lib/flow/save";
import { linked, type Focus } from "~/features/configuration/lib/flow/trace";
import { FlowCanvas } from "./canvas";
import type { PauseLoop } from "~/features/configuration/components/loops/list";
import {
  FlowContext,
  type FlowAgent,
  type FlowState,
  type LabelEditor,
  type ShownLoop,
} from "./context";
import {
  drawerHeadingId,
  LoopDrawer,
} from "~/features/configuration/components/loops/flow/drawer/drawer";
import { loopButtonId } from "./loop-node";
import { useFit, useReveal } from "./reveal";

/** The canvas's space around the layout: the margin above it and the zoom buttons below. */
const CANVAS_PADDING = 120;

type FlowWorkspaceProps = {
  readonly row: ReadonlyArray<FlowLabel>;
  readonly loops: ReadonlyArray<ShownLoop>;
  readonly declared: Labels;
  readonly editable: boolean;
  /** The label editing, or `null` where the member can't change labels. */
  readonly labelEditor: LabelEditor | null;
  readonly failures: ReadonlyMap<LoopName, DraftFailure>;
  readonly edit: (loop: LoopName, edit: LoopEdit) => void;
  readonly setField: (loop: LoopName, path: string, value: Schema.Json | undefined) => void;
  readonly reload: (loop: LoopName) => void;
  /** The roster's agents, for the drawer's agent choice. */
  readonly roster: ReadonlyArray<FlowAgent>;
  /** The project's loops, by name, for the drawer's fix loop. */
  readonly projectLoops: ReadonlyArray<string>;
  readonly pause: PauseLoop | null;
};

/**
 * The canvas of a project's loops and the drawer of the selected loop, which floats over the
 * canvas's right side. It renders inside a `ReactFlowProvider`.
 */
export const FlowWorkspace = ({
  row,
  loops,
  declared,
  editable,
  labelEditor,
  failures,
  edit,
  setField,
  reload,
  roster,
  projectLoops,
  pause,
}: FlowWorkspaceProps) => {
  const [selected, setSelected] = useState<Focus | null>(null);
  const [hovered, setHovered] = useState<Focus | null>(null);
  const [open, setOpen] = useState<RowKey | null>(null);
  const [creating, setCreating] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  // The canvas mounts once the pane has a width, so that it opens at its viewport.
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const reveal = useReveal();
  const fit = useFit();
  const flowLoops = loops.map(({ loop }) => loop);
  const flowLines = lines(flowLoops);
  const flowStarts = starts(flowLoops);
  // A node or line that an edit removed, such as a renamed label, sends no pointer leave event:
  // a hover or selection of it is ignored.
  const shown = (target: Focus | null) => {
    switch (target?.kind) {
      case undefined:
        return false;
      case "label":
        return row.some(({ name }) => name === target.name);
      case "loop":
        return flowLoops.some(({ name }) => name === target.name);
      case "line":
        return [...flowLines, ...flowStarts].some(({ id }) => id === target.id);
    }
  };
  const focus = [hovered, selected].find(shown) ?? null;
  const layout = layoutFlow(
    row.map(({ name }) => name),
    layoutLoops(row, flowLoops, open),
  );
  // Only an admin adds a label.
  const slot = labelEditor?.declares === true ? labelSlot(layout) : null;
  const height = slot === null ? layout.height : slot.y + slot.height;
  const panel =
    selected?.kind === "loop" ? loops.find(({ loop }) => loop.name === selected.name) : undefined;
  /** Returns the width of the pane's right side that the drawer covers, in pixels. */
  const covered = () => {
    const drawer = document.querySelector('[data-slot="flow-drawer"]');
    return drawer !== null && getComputedStyle(drawer).position === "fixed" && pane.current !== null
      ? Math.max(
          0,
          pane.current.getBoundingClientRect().right - drawer.getBoundingClientRect().left,
        )
      : 0;
  };
  const select = (next: Focus | null) => {
    flushSync(() => setSelected(next));
    if (next?.kind !== "loop") return;
    // The drawer covers the canvas's right side: the selected loop pans clear of it, and the
    // drawer takes the focus. A focus scroll would also move the page, so none happens.
    reveal(pane.current, document.getElementById(loopButtonId(next.name)), covered());
    document.getElementById(drawerHeadingId)?.focus({ preventScroll: true });
  };
  const closePanel = () => {
    if (selected?.kind !== "loop") return;
    flushSync(() => setSelected(null));
    document.getElementById(loopButtonId(selected.name))?.focus({ preventScroll: true });
  };
  const state: FlowState = {
    editable,
    labelEditor,
    creating,
    setCreating,
    declared,
    labels: row,
    lit: focus === null ? null : linked(focus, flowLoops, flowLines, flowStarts),
    selected,
    failures,
    open,
    setOpen,
    select,
    hover: setHovered,
    edit,
    setField,
  };
  const escape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || selected === null) return;
    // Escape in a row's popover or a label menu closes only that.
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('[data-slot="popover-content"], [data-slot="dropdown-menu-content"]') !== null
    )
      return;
    if (selected.kind === "loop") closePanel();
    else setSelected(null);
  };
  return (
    <FlowContext value={state}>
      <div
        style={{ "--flow-height": `${height + CANVAS_PADDING}px` }}
        className="flex flex-col md:min-h-(--flow-height)"
        onKeyDown={escape}
      >
        <div
          ref={(element) => {
            pane.current = element;
            if (element !== null) setPaneWidth(element.clientWidth);
          }}
          className="relative h-96 min-w-0 md:h-(--flow-height)"
          // Only keyboard focus pans: a pan on a pointer's focus would move the node from under it
          // before the click.
          onFocus={(event) => {
            if (event.target.matches(":focus-visible"))
              reveal(pane.current, event.target, covered());
          }}
        >
          {paneWidth !== null && (
            <FlowCanvas
              layout={layout}
              row={row.map((label) => ({
                ...label,
                note: labelNote(label.name, flowLoops),
                items: labelItems(label.name, flowLoops),
              }))}
              loops={
                new Map(
                  loops.map(({ loop, agent, paused, changed }) => [
                    loop.name,
                    {
                      loop,
                      agent,
                      paused,
                      changed,
                      alsoOn: otherStartLabels(row, loop),
                      rows: nodeRows(loop, open),
                    },
                  ]),
                )
              }
              slot={slot}
              paneWidth={paneWidth}
              fit={() => fit(pane.current, covered())}
            />
          )}
        </div>
        {panel !== undefined && (
          <LoopDrawer
            key={panel.loop.name}
            entry={panel}
            roster={roster}
            loops={projectLoops}
            failure={failures.get(panel.loop.name)}
            pause={pause}
            pane={pane}
            reload={() => reload(panel.loop.name)}
            close={closePanel}
          />
        )}
      </div>
    </FlowContext>
  );
};
