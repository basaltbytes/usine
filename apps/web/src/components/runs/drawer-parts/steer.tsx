import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ProjectScope } from "@usine/core/access";
import { AnchorKind, AnchorReference, ConversationTitle } from "@usine/core/conversation";
import type { ProjectId } from "@usine/core/project";
import type { RunView } from "@usine/api/run";
import { useState } from "react";
import { SupervisorUnavailable } from "~/components/conversations/footer";
import { PromptInput } from "~/components/conversations/prompt-input";
import { ErrorAlert } from "~/components/error-alert";
import { useReadOnlyReason } from "~/hooks/use-conversation-access";
import { useOpenConversation } from "~/hooks/use-open-conversation";
import { usePlaces } from "~/hooks/use-places";
import { type Draft, firstMessage } from "~/lib/conversations/attachments";
import { conversationApi, rejectionMessage } from "~/lib/api";
import { firstPlace, placePayload } from "~/lib/conversations/computers";
import { conversationsQuery } from "~/lib/conversations/queries";
import { steerPlaceholder, steerPreamble, steerTitle } from "~/lib/runs/strings";

type SteerProps = {
  readonly run: Pick<RunView, "id" | "loop" | "repository">;
  readonly project: ProjectId;
  /** The number of the Run's Item, or null for a Run without one. */
  readonly item: number | null;
};

/**
 * A message box that starts a supervisor conversation about the Run, anchored to it, and opens the
 * conversation. It runs where a new conversation does, and says why when no place can run it. Renders
 * nothing for a member who can't post in the Run's project.
 */
export const Steer = ({ run, project, item }: SteerProps) => {
  const queryClient = useQueryClient();
  const open = useOpenConversation();
  const scope = ProjectScope.make({ project });
  const readOnly = useReadOnlyReason(scope);
  const places = usePlaces();
  const place = firstPlace(places.catalog, places.instance, places.computers);
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<ReadonlyArray<File>>([]);
  const start = useMutation({
    mutationFn: async ({ text, files }: Draft) => {
      const { message, ...initial } = await firstMessage({
        text: `${steerPreamble(run.loop, run.repository, run.id)}\n\n${text}`,
        files,
      });
      return conversationApi((client) =>
        client.startConversation({
          payload: {
            scope,
            message: { ...message, place: placePayload(place) },
            ...initial,
            anchor: { kind: AnchorKind.make("run"), reference: AnchorReference.make(run.id) },
            title: ConversationTitle.make(steerTitle(run.loop, item)),
          },
        }),
      );
    },
    onSuccess: async (record) => {
      setDraft("");
      setFiles([]);
      await queryClient.invalidateQueries({ queryKey: conversationsQuery().queryKey });
      open(record.conversation.id);
    },
  });
  if (readOnly !== undefined) return null;
  return (
    <div className="shrink-0 space-y-2 border-t px-4 py-3">
      {start.isError && <ErrorAlert message={rejectionMessage(start.error)} />}
      {places.loaded && !places.available ? (
        <SupervisorUnavailable />
      ) : (
        <PromptInput
          value={draft}
          change={setDraft}
          files={files}
          changeFiles={setFiles}
          sending={start.isPending}
          blocked={!places.loaded}
          send={start.mutate}
          placeholder={steerPlaceholder}
        />
      )}
    </div>
  );
};
