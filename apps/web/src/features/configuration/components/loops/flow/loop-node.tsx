import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import {
  shortName,
  type Labels,
  type FlowLoop,
  type Moment,
} from "~/features/configuration/lib/flow/model";
import { loopNodeId } from "~/features/configuration/lib/flow/trace";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { AgentBrain } from "~/components/agent-brain";
import { TextTooltip } from "~/components/text-tooltip";
import { triggerLabel } from "~/lib/strings";
import { useFlow, type FlowAgent } from "./context";
import { ItemKindIcon } from "./item-kind";
import { FlowRow, LabelToken } from "./row";

export type LoopNodeData = {
  readonly loop: FlowLoop;
  readonly agent: FlowAgent;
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

/** One header line: what the labels mean for the loop, then the labels, each in its color. */
const ChipLine = ({ words, labels }: ChipLineProps) => (
  <TextTooltip text={`${words} ${labels.join(", ")}`} repeats>
    <p className="flex h-6.5 shrink-0 items-center gap-2 overflow-hidden px-3 text-xs">
      <span className="shrink-0 text-muted-foreground">{words}</span>
      {labels.map((name) => (
        <LabelToken key={name} name={name} />
      ))}
    </p>
  </TextTooltip>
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
        "flex h-full w-84 flex-col rounded-lg border border-input bg-popover shadow-raised transition-opacity duration-(--duration-fast) ease-out",
        lit !== null && !lit.has(loopNodeId(loop.name)) && "opacity-15",
        isSelected && "ring-2 ring-ring/70 ring-inset",
        failed && "border-destructive/60",
      )}
    >
      <button
        type="button"
        id={loopButtonId(loop.name)}
        aria-expanded={isSelected}
        className="flex h-13.5 w-full shrink-0 cursor-pointer flex-col justify-center gap-0.5 rounded-t-lg px-3 text-left outline-none transition-colors duration-150 ease-out hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
        onClick={() => select(isSelected ? null : { kind: "loop", name: loop.name })}
      >
        <span className="flex w-full items-baseline gap-2">
          <span className="truncate font-mono text-sm font-medium">{shortName(loop.name)}</span>
          {failed ? (
            <span className="shrink-0 text-xs text-destructive">{flowCopy.notSaved}</span>
          ) : (
            changed && (
              <span className="shrink-0 text-xs text-muted-foreground">{flowCopy.changedMark}</span>
            )
          )}
          <TextTooltip text={flowCopy.runsOn(loop.stream)}>
            <span className="ml-auto flex shrink-0 items-center gap-1 self-center text-xs text-muted-foreground">
              <ItemKindIcon kind={loop.stream} label={null} />
              {triggerLabel(loop.stream)}
            </span>
          </TextTooltip>
        </span>
        <span className="flex w-full items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">
            {paused ? `${agent.name}, ${flowCopy.paused}` : agent.name}
          </span>
          {agent.brain !== null && <AgentBrain brain={agent.brain} />}
        </span>
      </button>
      {alsoOn.length > 0 && <ChipLine words={flowCopy.alsoOn} labels={alsoOn} />}
      {loop.without.length > 0 && <ChipLine words={flowCopy.without} labels={loop.without} />}
      <ul className="border-t border-border py-1">
        {rows.length === 0 ? (
          <li className="flex h-7 items-center px-3 text-xs text-muted-foreground italic">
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
