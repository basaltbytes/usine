import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Interrupt, type OperatorAction, OperatorMessage } from "@usine/core/attempt/channel";
import type { RunId } from "@usine/core/run";
import { SessionIntervention } from "@usine/api/run";
import { useRef, useState } from "react";
import { usePageCommands } from "~/components/command-palette/context";
import { PromptInput } from "~/components/conversations/prompt-input";
import { ErrorAlert } from "~/components/error-alert";
import { api } from "~/lib/api";
import { sendLabel } from "~/lib/conversations/strings";
import { runDetailKey } from "~/lib/runs/queries";
import { resumeActions, sessionTarget, sessionWaits } from "~/lib/runs/session-control";
import {
  messageAgentLabel,
  pauseAgentLabel,
  resumeAgentLabel,
  sendAndResumeLabel,
} from "~/lib/runs/strings";
import type { TranscriptSession } from "~/lib/runs/transcript/model";
import { pauseKeys } from "~/lib/strings";

type SessionComposerProps = { readonly runId: RunId; readonly session: TranscriptSession };

/**
 * The message box of a live session. Its one button pauses the agent, lets it go on, or sends the
 * text. A message places a Hold: without one, an agent that only answers the message ends the
 * session, and the attempt ends or fails with that answer.
 */
export const SessionComposer = ({ runId, session }: SessionComposerProps) => {
  const [draft, setDraft] = useState("");
  const queryClient = useQueryClient();
  const waits = sessionWaits(session);
  const agent = session.session.agent;
  const request = useMutation({
    mutationFn: async (actions: ReadonlyArray<OperatorAction>) => {
      for (const action of actions) {
        // oxlint-disable-next-line no-await-in-loop -- The Release ends the Hold of the turn that the message before it starts.
        await api((client) =>
          client.intervene({
            params: { runId },
            payload: SessionIntervention.make({
              attemptId: session.attemptId,
              target: sessionTarget(session),
              action,
            }),
          }),
        );
      }
    },
    onSuccess: (_result, [action]) => {
      if (action?._tag === "OperatorMessage")
        setDraft((current) => (current.trim() === action.message ? "" : current));
    },
    // The button follows the session, so it stays disabled until the session is read again.
    onSettled: () => queryClient.invalidateQueries({ queryKey: runDetailKey(runId) }),
  });
  // Two quick presses of Enter arrive before the first one renders as pending.
  const asking = useRef(false);
  const ask = (actions: ReadonlyArray<OperatorAction>) => {
    if (asking.current) return;
    asking.current = true;
    request.mutate(actions, {
      onSettled: () => {
        asking.current = false;
      },
    });
  };
  const send = () => ask([OperatorMessage.make({ message: draft.trim() })]);
  const toggle = () => ask(waits ? resumeActions(session) : [Interrupt.make()]);
  const sending = request.isPending && request.variables[0]?._tag === "OperatorMessage";
  usePageCommands(
    request.isPending
      ? []
      : [
          {
            label: waits ? resumeAgentLabel(agent) : pauseAgentLabel(agent),
            run: toggle,
            key: pauseKeys.key,
          },
          ...(draft.trim() === ""
            ? []
            : [{ label: waits ? sendAndResumeLabel : sendLabel, run: send }]),
        ],
  );
  return (
    <div className="space-y-2">
      {request.isError && <ErrorAlert message={request.error.message} />}
      <PromptInput
        label={messageAgentLabel(agent)}
        value={draft}
        change={setDraft}
        send={send}
        sending={sending}
        blocked={request.isPending}
        action={{ kind: waits ? "resume" : "pause", busy: request.isPending, run: toggle }}
      />
    </div>
  );
};
