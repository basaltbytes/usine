import type { BrainSpec } from "@usine/core/agent/brain";
import { HarnessName } from "~/components/harness-name";

type BrainLineProps = {
  readonly brain: Pick<BrainSpec, "harness" | "model" | "effort">;
};

/** Renders a brain as its harness's name, then its model and effort, separated by " · ". */
export const BrainLine = ({ brain }: BrainLineProps) => (
  <span data-slot="brain-line">
    <HarnessName harness={brain.harness} />
    {` · ${brain.model} · ${brain.effort}`}
  </span>
);
