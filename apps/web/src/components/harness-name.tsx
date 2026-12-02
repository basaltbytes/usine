import type { Harness } from "@usine/core/agent/brain";
import { BrandMarkIcon } from "~/components/brand-mark";
import { useHarnessShown } from "~/lib/configuration/capabilities";

type HarnessNameProps = {
  readonly harness: Harness;
};

/**
 * Renders a harness's mark, if it has one, then its label, as inline text that wraps and truncates
 * with the text around it.
 */
export const HarnessName = ({ harness }: HarnessNameProps) => {
  const { label, mark } = useHarnessShown()(harness);
  return (
    <span data-slot="harness-name">
      {mark !== null && (
        // The 20px box is centred on the middle of the text's line, which is 0.36em above the
        // baseline in both fonts, so the line keeps its height and the label its baseline.
        <span className="mr-2 inline-flex align-[calc(0.36em-10px)]">
          <BrandMarkIcon mark={mark} />
        </span>
      )}
      {label}
    </span>
  );
};
