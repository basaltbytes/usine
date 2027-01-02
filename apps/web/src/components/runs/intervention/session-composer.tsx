import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Interrupt, type OperatorAction } from "@usine/core/attempt/channel";
import type { RunId } from "@usine/core/run";
import { SessionIntervention } from "@usine/api/run";
import { useRef, useState } from "react";
import { usePageCommands } from "~/components/command-palette/context";
import { PromptInput } from "~/components/conversations/prompt-input";
import { ErrorAlert } from "~/components/error-alert";
import { api } from "~/lib/api";
import { sendLabel } from "~/lib/conversations/strings";
import { runDetailKey } from "~/lib/runs/queries";
import {
  messageActions,
  resumeActions,
  sessionTarget,
  sessionWaits,
} from "~/lib/runs/session-control";
import {
  messageAgentLabel,
  pauseAgentLabel,
  resumeAgentLabel,
  sendAndResumeLabel,
} from "~/lib/runs/strings";
import type { TranscriptSession } from "~/lib/runs/transcript/model";
import { pauseKeys } from "~/lib/strings";

type SessionComposerProps = { readonly runId: RunId; readonly session: TranscriptSession };

interface SessionRequest {
  readonly actions: ReadonlyArray<OperatorAction>;
  /** The text of the box that the actions send, or `null` for a pause or a resume. */
  readonly text: string | null;
}

/**
 * The message box of a live session. Its one button pauses the agent, lets it go on, or sends the
 * text. The run doesn't wait after a message: an agent that only answers it goes on with its task.
 */
export const SessionComposer = ({ runId, session }: SessionComposerProps) => {
  const [draft, setDraft] = useState("");
  const queryClient = useQueryClient();
  const waits = sessionWaits(session);
  const agent = session.session.agent;
  const request = useMutation({
    mutationFn: async ({ actions }: SessionRequest) => {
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
    onSuccess: (_result, { text }) => {
      if (text !== null) setDraft((current) => (current.trim() === text ? "" : current));
    },
    // The button follows the session, so it stays disabled until the session is read again.
    onSettled: () => queryClient.invalidateQueries({ queryKey: runDetailKey(runId) }),
  });
  // Two quick presses of Enter arrive before the first one renders as pending.
  const asking = useRef(false);
  const ask = (asked: SessionRequest) => {
    if (asking.current) return;
    asking.current = true;
    request.mutate(asked, {
      onSettled: () => {
        asking.current = false;
      },
    });
  };
  const send = () => {
    const text = draft.trim();
    ask({ actions: messageActions(session, text), text });
  };
  const toggle = () =>
    ask({ actions: waits ? resumeActions(session) : [Interrupt.make()], text: null });
  const sending = request.isPending && request.variables.text !== null;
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
