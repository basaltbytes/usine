import type { HarnessPresentation } from "@usine/agents/harness";
import { BrandMarkIcon } from "~/components/brand-mark";
import type { LabeledOption } from "./fields";

/** Returns a choice for each harness, in catalog order: its ID, label, and mark, if any. */
export const harnessChoices = (
  details: readonly HarnessPresentation[] | undefined,
): readonly LabeledOption[] =>
  (details ?? []).map(({ id, label, mark }) => ({
    value: id,
    label,
    leading: mark === null ? undefined : <BrandMarkIcon mark={mark} />,
  }));
