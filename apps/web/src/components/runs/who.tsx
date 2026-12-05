import type { BrainSpec } from "@usine/core/agent/brain";
import { BrandMarkIcon } from "~/components/brand-mark";
import { TextTooltip } from "~/components/text-tooltip";
import { useHarnessShown } from "~/lib/configuration/capabilities";

type RunWhoProps = {
  readonly agent: string;
  /** The brain the Run's newest Attempt used, or its Agent's saved brain before any Attempt. */
  readonly brain: Pick<BrainSpec, "harness" | "model" | "effort">;
};

/** Renders the harness's mark, then the Agent's name; the harness, model, and effort are the tooltip. */
export const RunWho = ({ agent, brain }: RunWhoProps) => {
  const { label, mark } = useHarnessShown()(brain.harness);
  return (
    <TextTooltip text={`${label} · ${brain.model} · ${brain.effort}`}>
      <span data-slot="run-who" className="inline-flex items-center gap-1.5 whitespace-nowrap">
        {mark !== null && <BrandMarkIcon mark={mark} />}
        {agent}
      </span>
    </TextTooltip>
  );
};
