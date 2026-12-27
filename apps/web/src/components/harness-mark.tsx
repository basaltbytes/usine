import type { Harness } from "@usine/core/agent/brain";
import { BrandMarkIcon } from "~/components/brand-mark";
import { useHarnessShown } from "~/lib/configuration/capabilities";

type HarnessMarkProps = { readonly harness: Harness };

/**
 * Renders a harness's mark at 14px in a 16px box, with the harness's label as accessible name, or
 * its label as muted text if the harness has no mark.
 */
export const HarnessMark = ({ harness }: HarnessMarkProps) => {
  const { label, mark } = useHarnessShown()(harness);
  return mark === null ? (
    <span className="shrink-0 text-muted-foreground">{label}</span>
  ) : (
    <span
      role="img"
      aria-label={label}
      className="flex size-4 shrink-0 items-center justify-center [&_[data-slot=brand-mark]]:size-3.5"
    >
      <BrandMarkIcon mark={mark} />
    </span>
  );
};
