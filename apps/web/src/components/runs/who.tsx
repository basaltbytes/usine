import type { BrainView } from "@usine/api/brain";
import { BrandMarkIcon } from "~/components/brand-mark";
import { TextTooltip } from "~/components/text-tooltip";
import { modelLine } from "~/lib/strings";
import { useHarnessShown } from "~/lib/configuration/capabilities";

type RunWhoProps = {
  readonly agent: string;
  /** The brain the Run's newest Attempt used, or its Agent's saved brain before any Attempt. */
  readonly brain: BrainView;
};

/**
 * Renders the harness's mark, the Agent's name, then the model and options it ran with. The
 * harness's label is the mark's tooltip and accessible name.
 */
export const RunWho = ({ agent, brain }: RunWhoProps) => {
  const { label, mark } = useHarnessShown()(brain.harness);
  return (
    <span data-slot="run-who" className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {mark === null ? (
        <span>{label}</span>
      ) : (
        <TextTooltip text={label}>
          <span role="img" aria-label={label} className="inline-flex">
            <BrandMarkIcon mark={mark} />
          </span>
        </TextTooltip>
      )}
      <span>{agent}</span>
      <span className="text-faint">– {modelLine(brain, " ")}</span>
    </span>
  );
};
