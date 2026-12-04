import type { BrainSpec } from "@usine/core/agent/brain";
import { BrandMarkIcon } from "~/components/brand-mark";
import { useHarnessShown } from "~/lib/configuration/capabilities";
import { cn } from "~/lib/utils";

type AgentBrainProps = {
  readonly brain: Pick<BrainSpec, "harness" | "model">;
  readonly className?: string;
};

/**
 * The short form of an agent's brain: its harness's mark, then its model. A harness without a mark
 * shows its label. The harness's label is the mark's accessible name.
 */
export const AgentBrain = ({ brain, className }: AgentBrainProps) => {
  const { label, mark } = useHarnessShown()(brain.harness);
  return (
    <span
      data-slot="agent-brain"
      className={cn("inline-flex min-w-0 items-center gap-1.5", className)}
    >
      {mark === null ? (
        <span className="shrink-0">{label}</span>
      ) : (
        <>
          <BrandMarkIcon mark={mark} />
          <span className="sr-only">{label}</span>
        </>
      )}
      <code className="truncate font-mono text-xs">{brain.model}</code>
    </span>
  );
};
