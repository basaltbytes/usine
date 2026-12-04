import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { useId } from "react";
import { LabelBadge } from "~/components/label-badge";
import type { FlowLabel, LabelNote } from "~/features/configuration/lib/flow/graph";
import { labelNodeId } from "~/features/configuration/lib/flow/trace";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { useFlow } from "./context";

type LabelNodeData = { readonly label: FlowLabel; readonly note: LabelNote | null };

export type LabelNodeType = Node<LabelNodeData, "label">;

/** A label of the label row: its lane and chip, with a note above when no loop adds it. */
export const LabelNode = ({ data }: NodeProps<LabelNodeType>) => {
  const { lit, selected, select } = useFlow();
  const noteId = useId();
  const { label, note } = data;
  const isSelected = selected?.kind === "label" && selected.name === label.name;
  return (
    <div
      className={cn(
        "relative h-15 w-44 transition-opacity duration-(--duration-fast) ease-out",
        lit !== null && !lit.has(labelNodeId(label.name)) && "opacity-15",
      )}
    >
      {note !== null && (
        <p
          id={noteId}
          className="pointer-events-none absolute bottom-full left-5 mb-1 text-xs whitespace-nowrap text-muted-foreground"
        >
          {flowCopy.notes[note]}
        </p>
      )}
      <button
        type="button"
        aria-pressed={isSelected}
        aria-describedby={note === null ? undefined : noteId}
        className="flex size-full cursor-pointer flex-col items-start justify-center gap-1 rounded-full border border-border bg-card px-5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset aria-pressed:ring-2 aria-pressed:ring-ring/70 aria-pressed:ring-inset"
        onClick={() => select(isSelected ? null : { kind: "label", name: label.name })}
      >
        <span className="max-w-full truncate text-xs text-muted-foreground">
          {label.lane ?? flowCopy.noLane}
        </span>
        <LabelBadge name={label.name} label={label} className="max-w-full" />
      </button>
      <Handle
        type="target"
        position={Position.Bottom}
        isConnectable={false}
        className="invisible"
      />
    </div>
  );
};
