import type { HarnessPresentation } from "@usine/agents/harness";
import type { Harness } from "@usine/core/agent/brain";
import { BrandMarkIcon } from "~/components/brand-mark";
import type { LabeledOption } from "~/components/configuration/choice-select";

/**
 * Returns a choice for each harness of `details`, in catalog order, or for each of `only`, in its
 * order: the harness's ID, label, and mark, if any. A harness of `only` that `details` doesn't list
 * shows its ID.
 */
export const harnessChoices = (
  details: readonly HarnessPresentation[] | undefined,
  only?: readonly Harness[],
): readonly LabeledOption[] =>
  (only === undefined
    ? (details ?? [])
    : only.map((id) => details?.find((detail) => detail.id === id) ?? { id, label: id, mark: null })
  ).map(({ id, label, mark }) => ({
    value: id,
    label,
    leading: mark === null ? undefined : <BrandMarkIcon mark={mark} />,
  }));
