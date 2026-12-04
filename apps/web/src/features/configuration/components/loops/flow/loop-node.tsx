import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { Labels, FlowLoop, Moment } from "~/features/configuration/lib/flow/model";
import { loopNodeId } from "~/features/configuration/lib/flow/trace";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { useFlow } from "./context";
import { ItemKindIcon } from "./item-kind";
import { FlowLabelChip } from "./labels";
import { FlowRow, shortName } from "./row";

export type LoopNodeData = {
  readonly loop: FlowLoop;
  readonly agent: string;
  readonly paused: boolean;
  /** Whether the loop has a draft that Save would write. */
  readonly changed: boolean;
  /** The labels it starts on other than the one it is under. */
  readonly alsoOn: Labels;
  readonly rows: ReadonlyArray<Moment>;
};

export type LoopNodeType = Node<LoopNodeData, "loop">;

/** The id of a loop node's header button, which selects the loop. */
export const loopButtonId = (loop: string) => `flow-loop-${loop}`;

type ChipLineProps = { readonly words: string; readonly labels: Labels };

const ChipLine = ({ words, labels }: ChipLineProps) => (
  <p className="flex h-6.5 shrink-0 items-center gap-1.5 overflow-hidden px-3">
    <span className="shrink-0 text-xs text-muted-foreground">{words}</span>
    {labels.map((name) => (
      <FlowLabelChip key={name} name={name} className="min-w-0" />
    ))}
  </p>
);

/**
 * A loop: its name, the kind of item it runs on, its agent, the other labels it starts on, the labels it starts without, and one
 * row per moment at which usine changes labels. Its heights match `flowSizes.loop`.
 */
export const LoopNode = ({ data }: NodeProps<LoopNodeType>) => {
  const { lit, selected, select, failures } = useFlow();
  const { loop, agent, paused, changed, alsoOn, rows } = data;
  const isSelected = selected?.kind === "loop" && selected.name === loop.name;
  const failed = failures.has(loop.name);
  return (
    <div
      className={cn(
        "flex h-full w-57 flex-col rounded-lg border border-input bg-popover shadow-raised transition-opacity duration-(--duration-fast) ease-out",
        lit !== null && !lit.has(loopNodeId(loop.name)) && "opacity-15",
        isSelected && "ring-2 ring-ring/70 ring-inset",
        failed && "border-destructive/60",
      )}
    >
      <button
        type="button"
        id={loopButtonId(loop.name)}
        aria-expanded={isSelected}
        className="flex h-13.5 w-full shrink-0 cursor-pointer flex-col justify-center gap-0.5 rounded-t-lg px-3 text-left outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
        onClick={() => select(isSelected ? null : { kind: "loop", name: loop.name })}
      >
        <span className="flex w-full items-baseline gap-2">
          <span className="truncate font-mono text-sm font-medium">{shortName(loop.name)}</span>
          {failed ? (
            <span className="ml-auto shrink-0 text-xs text-destructive">{flowCopy.notSaved}</span>
          ) : (
            changed && (
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                {flowCopy.changedMark}
              </span>
            )
          )}
        </span>
        <span className="flex w-full items-center gap-1.5 text-xs text-muted-foreground">
          <ItemKindIcon kind={loop.stream} label={flowCopy.runsOn(loop.stream)} />
          <span className="truncate">{paused ? `${agent}, ${flowCopy.paused}` : agent}</span>
        </span>
      </button>
      {alsoOn.length > 0 && <ChipLine words={flowCopy.alsoOn} labels={alsoOn} />}
      {loop.without.length > 0 && <ChipLine words={flowCopy.without} labels={loop.without} />}
      <ul className="border-t border-border py-1">
        {rows.length === 0 ? (
          <li className="flex h-7 items-center px-3 text-xs text-muted-foreground">
            {flowCopy.changesNoLabel}
          </li>
        ) : (
          rows.map((moment) => <FlowRow key={moment.id} loop={loop} moment={moment} />)
        )}
      </ul>
      <Handle type="source" position={Position.Right} isConnectable={false} className="invisible" />
    </div>
  );
};
