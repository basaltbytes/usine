import type { HarnessPresentation } from "@usine/agents/harness";
import type { Harness } from "@usine/core/agent/brain";
import { BrandMarkIcon } from "~/components/brand-mark";
import type { LabeledOption } from "~/components/configuration/choice-select";

/**
 * Returns a choice for each harness of `details`, or of `details` that `only` lists, in catalog
 * order: the harness's ID, label, and mark, if any.
 */
export const harnessChoices = (
  details: readonly HarnessPresentation[] | undefined,
  only?: readonly Harness[],
): readonly LabeledOption[] =>
  (details ?? [])
    .filter(({ id }) => only === undefined || only.includes(id))
    .map(({ id, label, mark }) => ({
      value: id,
      label,
      leading: mark === null ? undefined : <BrandMarkIcon mark={mark} />,
    }));
