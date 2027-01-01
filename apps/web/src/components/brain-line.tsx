import type { BrainView } from "@usine/api/brain";
import { HarnessName } from "~/components/harness-name";
import { modelLine } from "~/lib/strings";

type BrainLineProps = {
  readonly brain: BrainView;
};

/** Renders a brain as its harness's name, then its model and options, separated by " · ". */
export const BrainLine = ({ brain }: BrainLineProps) => (
  <span data-slot="brain-line">
    <HarnessName harness={brain.harness} />
    {` · ${modelLine(brain)}`}
  </span>
);
