import type { LoopName } from "@usine/core/loop";
import type { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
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
import { layoutFlow } from "~/features/configuration/lib/flow/layout";
import type { LoopEdit } from "~/features/configuration/lib/flow/edits";
import { lines, starts, type FlowLoop, type Labels } from "~/features/configuration/lib/flow/model";
import type { DraftFailure } from "~/features/configuration/lib/flow/save";
import { linked, type Focus } from "~/features/configuration/lib/flow/trace";
import { FlowCanvas } from "./canvas";
import { FlowContext, type FlowState } from "./context";
import { loopButtonId } from "./loop-node";
import { LoopPanel, panelHeadingId } from "./panel";
import { useReveal } from "./reveal";

/** A loop as the canvas shows it: with its draft, if it has one, and the read the draft began from. */
type ShownLoop = {
  readonly loop: FlowLoop;
  readonly read: ConfigurationEntityView;
  readonly agent: string;
  readonly paused: boolean;
  /** Whether the loop has a draft that Save would write. */
  readonly changed: boolean;
};

/** The canvas's space around the layout: the margin above it and the zoom buttons below. */
const CANVAS_PADDING = 120;

type FlowWorkspaceProps = {
  readonly row: ReadonlyArray<FlowLabel>;
  readonly loops: ReadonlyArray<ShownLoop>;
  readonly declared: Labels;
  readonly editable: boolean;
  readonly failures: ReadonlyMap<LoopName, DraftFailure>;
  readonly edit: (loop: LoopName, edit: LoopEdit) => void;
  readonly reload: (loop: LoopName) => void;
};

/**
 * The canvas of a project's loops and the side panel of the selected loop. It renders inside a
 * `ReactFlowProvider`.
 */
export const FlowWorkspace = ({
  row,
  loops,
  declared,
  editable,
  failures,
  edit,
  reload,
}: FlowWorkspaceProps) => {
  const [selected, setSelected] = useState<Focus | null>(null);
  const [hovered, setHovered] = useState<Focus | null>(null);
  const [open, setOpen] = useState<RowKey | null>(null);
  const pane = useRef<HTMLDivElement>(null);
  const reveal = useReveal();
  const flowLoops = loops.map(({ loop }) => loop);
  const focus = hovered ?? selected;
  const layout = layoutFlow(
    row.map(({ name }) => name),
    layoutLoops(row, flowLoops, open),
  );
  const panel =
    selected?.kind === "loop" ? loops.find(({ loop }) => loop.name === selected.name) : undefined;
  const select = (next: Focus | null) => {
    flushSync(() => setSelected(next));
    if (next?.kind !== "loop") return;
    // The panel narrows the canvas: the selected loop stays in view, and the panel takes the focus.
    reveal(pane.current, document.getElementById(loopButtonId(next.name)));
    document.getElementById(panelHeadingId)?.focus();
  };
  const closePanel = () => {
    if (selected?.kind !== "loop") return;
    flushSync(() => setSelected(null));
    document.getElementById(loopButtonId(selected.name))?.focus();
  };
  const state: FlowState = {
    editable,
    declared,
    labels: row,
    lit: focus === null ? null : linked(focus, flowLoops, lines(flowLoops), starts(flowLoops)),
    selected,
    failures,
    open,
    setOpen,
    select,
    hover: setHovered,
    edit,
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
        style={{ "--flow-height": `${layout.height + CANVAS_PADDING}px` }}
        className="flex flex-col overflow-hidden rounded-lg border border-border md:h-(--flow-height) md:max-h-[calc(100dvh-12rem)] md:min-h-136 md:flex-row"
        onKeyDown={escape}
      >
        <div
          ref={pane}
          className="relative h-96 min-w-0 md:h-auto md:flex-1"
          // Only keyboard focus pans: a pan on a pointer's focus would move the node from under it
          // before the click.
          onFocus={(event) => {
            if (event.target.matches(":focus-visible")) reveal(pane.current, event.target);
          }}
        >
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
          />
        </div>
        {panel !== undefined && (
          <LoopPanel
            key={panel.loop.name}
            loop={panel.loop}
            agent={panel.agent}
            read={panel.read}
            reload={() => reload(panel.loop.name)}
            close={closePanel}
          />
        )}
      </div>
    </FlowContext>
  );
};
