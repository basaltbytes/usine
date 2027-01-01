import { PlusIcon } from "@phosphor-icons/react";
import { PluginName } from "@usine/core/plugin";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { useId } from "react";
import { labelTextColor } from "~/components/label-badge";
import { PluginMark } from "~/components/plugin-mark";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import type { FlowLabel, LabelNote } from "~/features/configuration/lib/flow/graph";
import type { ItemKind } from "~/features/configuration/lib/flow/model";
import { labelNodeId } from "~/features/configuration/lib/flow/trace";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { useFlow } from "~/features/configuration/components/loops/flow/context";
import { ItemKindIcon } from "~/features/configuration/components/loops/flow/item-kind";
import { LabelForm } from "./form";

type LabelNodeData = {
  readonly label: FlowLabel;
  readonly note: LabelNote | null;
  /** The kinds of item that carry the label; none for a label that no loop uses. */
  readonly items: ReadonlyArray<ItemKind>;
};

export type LabelNodeType = Node<LabelNodeData, "label">;

/** The slot after the last label, which opens the form of a new label. */
export type SlotNodeType = Node<Record<string, never>, "slot">;

/** Returns the CSS color of a label's node accent and lines. */
export const accentColor = (label: FlowLabel) => labelTextColor(label.accent);

/** The plugin that the issues and pull requests with a label come from. */
const github = PluginName.make("github");

const nodeButton =
  "flex size-full cursor-pointer flex-col justify-center gap-0.5 rounded-lg bg-(--accent)/12 px-3 text-left ring-1 ring-(--accent)/35 outline-none ring-inset focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:ring-2 aria-pressed:ring-(--accent) aria-expanded:ring-2 aria-expanded:ring-(--accent)";

/**
 * A label: its name in its accent on a tint of it, the GitHub mark and the kinds of item that carry
 * it, then its lane and a note when no loop adds it. Its size matches `flowSizes.label`. Where the member can edit
 * labels, it opens the label's form in place.
 */
export const LabelNode = ({ data }: NodeProps<LabelNodeType>) => {
  const { lit, selected, select, labelEditor } = useFlow();
  const noteId = useId();
  const { label, note, items } = data;
  const isSelected = selected?.kind === "label" && selected.name === label.name;
  const content = (
    <>
      <span className="flex min-w-0 items-center gap-2 text-(--accent)">
        <span className="truncate text-sm font-medium">{label.name}</span>
        {items.length > 0 && (
          <span className="ml-auto flex gap-1 opacity-70">
            <PluginMark plugin={github} />
            <span role="img" aria-label={flowCopy.labelOn(items)} className="flex gap-1">
              {items.map((kind) => (
                <ItemKindIcon key={kind} kind={kind} label={null} />
              ))}
            </span>
          </span>
        )}
      </span>
      <span className="truncate text-xs text-muted-foreground">
        {label.lane ?? flowCopy.noLane}
        {note !== null && (
          <>
            {" · "}
            <span id={noteId}>{flowCopy.notes[note]}</span>
          </>
        )}
      </span>
    </>
  );
  return (
    <div
      style={{ "--accent": accentColor(label) }}
      className={cn(
        "relative h-13 w-50 transition-opacity duration-(--duration-fast) ease-out",
        lit !== null && !lit.has(labelNodeId(label.name)) && "opacity-15",
      )}
    >
      {labelEditor === null ? (
        <button
          type="button"
          aria-pressed={isSelected}
          aria-describedby={note === null ? undefined : noteId}
          className={nodeButton}
          onClick={() => select(isSelected ? null : { kind: "label", name: label.name })}
        >
          {content}
        </button>
      ) : (
        <Popover
          open={isSelected}
          onOpenChange={(next) => select(next ? { kind: "label", name: label.name } : null)}
        >
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-describedby={note === null ? undefined : noteId}
                className={nodeButton}
              />
            }
          >
            {content}
          </PopoverTrigger>
          <PopoverContent
            variant="detail"
            side="right"
            align="start"
            sideOffset={14}
            className="w-88"
          >
            <LabelForm label={label} editor={labelEditor} close={() => select(null)} />
          </PopoverContent>
        </Popover>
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

/** The slot after the last label: it opens the form of a new label in place. */
export const NewLabelNode = () => {
  const { creating, setCreating, labelEditor } = useFlow();
  if (labelEditor === null) return null;
  return (
    <Popover open={creating} onOpenChange={setCreating}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="flex h-13 w-50 cursor-pointer items-center gap-2 rounded-lg border border-dashed border-foreground/15 px-3 text-sm text-muted-foreground outline-none transition-colors duration-100 hover:border-foreground/30 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset aria-expanded:border-ring/70 aria-expanded:text-foreground"
          />
        }
      >
        <PlusIcon aria-hidden className="size-3.5" />
        {flowCopy.label.newLabel}
      </PopoverTrigger>
      <PopoverContent variant="detail" side="right" align="start" sideOffset={14} className="w-88">
        <LabelForm label={null} editor={labelEditor} close={() => setCreating(false)} />
      </PopoverContent>
    </Popover>
  );
};
