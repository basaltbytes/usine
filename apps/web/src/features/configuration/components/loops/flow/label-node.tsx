import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { useId } from "react";
import { LabelBadge, labelTextColor } from "~/components/label-badge";
import type { FlowLabel, LabelNote } from "~/features/configuration/lib/flow/graph";
import type { ItemKind } from "~/features/configuration/lib/flow/model";
import { labelNodeId } from "~/features/configuration/lib/flow/trace";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { useFlow } from "./context";
import { ItemKindIcon } from "./item-kind";

type LabelNodeData = {
  readonly label: FlowLabel;
  readonly note: LabelNote | null;
  /** The kinds of item that carry the label; none for a label that no loop uses. */
  readonly items: ReadonlyArray<ItemKind>;
};

export type LabelNodeType = Node<LabelNodeData, "label">;

/** Returns the CSS color of a label's node accent and lines. */
export const accentColor = (label: FlowLabel) => labelTextColor(label.accent);

/**
 * A label: its lane, chip, and the kinds of item that carry it, in its accent, with a note when no
 * loop adds it. Its size matches `flowSizes.label`.
 */
export const LabelNode = ({ data }: NodeProps<LabelNodeType>) => {
  const { lit, selected, select } = useFlow();
  const noteId = useId();
  const { label, note, items } = data;
  const isSelected = selected?.kind === "label" && selected.name === label.name;
  return (
    <div
      style={{ "--accent": accentColor(label) }}
      className={cn(
        "relative h-19 w-50 transition-opacity duration-(--duration-fast) ease-out",
        lit !== null && !lit.has(labelNodeId(label.name)) && "opacity-15",
      )}
    >
      <button
        type="button"
        aria-pressed={isSelected}
        aria-describedby={note === null ? undefined : noteId}
        className="grid size-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] content-start items-center gap-x-2 gap-y-1 rounded-xl border border-l-4 border-border border-l-(--accent) bg-card py-2 pr-3 pl-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset aria-pressed:ring-2 aria-pressed:ring-ring/70 aria-pressed:ring-inset"
        onClick={() => select(isSelected ? null : { kind: "label", name: label.name })}
      >
        <span className="truncate text-xs text-muted-foreground">
          {label.lane ?? flowCopy.noLane}
        </span>
        <LabelBadge
          name={label.name}
          label={label}
          className="col-start-1 max-w-full justify-self-start"
        />
        {items.length > 0 && (
          <span
            role="img"
            aria-label={flowCopy.labelOn(items)}
            className="col-start-2 row-start-1 flex gap-1 text-muted-foreground"
          >
            {items.map((kind) => (
              <ItemKindIcon key={kind} kind={kind} label={null} />
            ))}
          </span>
        )}
      </button>
      {note !== null && (
        <p
          id={noteId}
          className="pointer-events-none absolute right-3 bottom-2 left-4 truncate text-xs text-muted-foreground"
        >
          {flowCopy.notes[note]}
        </p>
      )}
      <Handle
        type="target"
        position={Position.Bottom}
        isConnectable={false}
        className="invisible"
      />
    </div>
  );
};
