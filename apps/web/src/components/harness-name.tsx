import type { Harness } from "@usine/core/agent/brain";
import { BrandMarkIcon } from "~/components/brand-mark";
import { useHarnessShown } from "~/lib/configuration/capabilities";

type HarnessNameProps = {
  readonly harness: Harness;
};

/** Renders a harness's mark, if it has one, then its label. */
export const HarnessName = ({ harness }: HarnessNameProps) => {
  const { label, mark } = useHarnessShown()(harness);
  return (
    <span data-slot="harness-name" className="inline-flex items-center gap-2 align-middle">
      {mark !== null && <BrandMarkIcon mark={mark} />}
      <span>{label}</span>
    </span>
  );
};
