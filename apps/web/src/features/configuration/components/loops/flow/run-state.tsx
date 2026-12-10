import type { LoopName } from "@usine/core/loop";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import type { PauseLoop } from "~/features/configuration/components/loops/list";
import { ResumeLoop } from "~/features/configuration/components/loops/resume";
import { LoopState } from "~/features/configuration/components/loops/state";
import { flowCopy } from "~/features/configuration/strings";
import { useQuery } from "@tanstack/react-query";
import { configurationQuery } from "~/lib/configuration/queries";

type RunStateProps = {
  readonly loop: LoopName;
  readonly paused: boolean;
  /** The pause action, or `null` where operator actions are unavailable. */
  readonly pause: PauseLoop | null;
};

/**
 * A loop's state, as the state tone rule draws it, and the action that changes it. Pause applies
 * at once; Resume asks first, with the items the loop matches now. Neither waits for Save.
 */
export const RunState = ({ loop, paused, pause }: RunStateProps) => {
  const can = useQuery({
    ...configurationQuery(),
    select: (configuration) => configuration.loops.find(({ name }) => name === loop)?.can,
  }).data;
  const permitted = (paused ? can?.unpause : can?.pause)?.allowed === true;
  const [resuming, setResuming] = useState(false);
  return (
    <span className="flex shrink-0 items-center gap-2 text-xs">
      <LoopState paused={paused} />
      {permitted && pause !== null && (
        <Button
          variant="outline"
          size="sm"
          disabled={pause.isPending}
          onClick={() => {
            if (paused) setResuming(true);
            else pause.mutate({ loop, paused: false });
          }}
        >
          {paused ? flowCopy.drawer.resume : flowCopy.drawer.pause}
        </Button>
      )}
      {resuming && pause !== null && (
        <ResumeLoop name={loop} pause={pause} close={() => setResuming(false)} />
      )}
    </span>
  );
};
