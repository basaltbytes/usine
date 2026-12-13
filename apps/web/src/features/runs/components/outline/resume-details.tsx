import { TextTooltip } from "~/components/text-tooltip";
import { useQuery } from "@tanstack/react-query";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { TerminalWindowIcon } from "@phosphor-icons/react";
import type { AttemptView } from "@usine/api/run";
import { Option } from "effect";
import { SessionHandoff } from "~/components/runs/transcript/handoff";
import { Button } from "~/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { sessionName } from "~/features/runs/lib/outline";
import type { TranscriptSession } from "~/lib/runs/transcript/model";

type ResumeDetailsProps = {
  readonly session: TranscriptSession;
  readonly attempt: AttemptView;
};

export const ResumeDetails = ({ session, attempt }: ResumeDetailsProps) => {
  const { data } = useQuery(capabilitiesQuery());
  const identity = session.session;
  const handoff = data?.harnessDetails.find(({ id }) => id === identity.brain.harness)?.handoff;
  if (
    identity._tag === "ChildSession" &&
    handoff?.gateway === false &&
    Option.isSome(identity.gatewayCredential)
  )
    return null;
  return (
    <Popover>
      <TextTooltip text="Resume details" repeats>
        <PopoverTrigger
          render={
            <Button
              tone="muted"
              variant="ghost"
              size="icon-sm"
              aria-label={`Resume details for ${sessionName(session)}`}
            />
          }
        >
          <TerminalWindowIcon aria-hidden="true" />
        </PopoverTrigger>
      </TextTooltip>
      <PopoverContent
        variant="detail"
        side="right"
        align="start"
        className="w-[28rem] max-w-[calc(100vw-2rem)]"
      >
        <SessionHandoff session={session} attempt={attempt} />
      </PopoverContent>
    </Popover>
  );
};
