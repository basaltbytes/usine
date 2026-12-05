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
      <span data-slot="run-who" className="whitespace-nowrap">
        {mark !== null && (
          // The 20px box is centred on the middle of the text's line, as in `HarnessName`, so the
          // name keeps its baseline beside other text.
          <span className="mr-1.5 inline-flex align-[calc(0.36em-10px)]">
            <BrandMarkIcon mark={mark} />
          </span>
        )}
        {agent}
      </span>
    </TextTooltip>
  );
};
