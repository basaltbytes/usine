import { KanbanIcon, SquaresFourIcon, UserIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ConversationId, defaultFormat, type TurnId } from "@usine/core/conversation";
import { sentence } from "@usine/api/computer/sentences";
import { isApiError } from "@usine/api/errors";
import { DateTime, Option } from "effect";
import { type RefObject, useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { PageFact } from "~/components/page";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "~/components/ui/message-scroller";
import { Skeleton } from "~/components/ui/skeleton";
import { AnchorFact } from "~/components/conversations/anchor-fact";
import { PanelFooter } from "~/components/conversations/footer";
import { PaneHeader } from "~/components/conversations/pane-header";
import { PromptInput } from "~/components/conversations/prompt-input";
import { RunsOn } from "~/components/conversations/runs-on";
import { TimelineEmpty, TurnMessages } from "~/components/conversations/timeline";
import { ConversationUsage } from "~/components/conversations/usage";
import { useMember, useReadOnlyReason, useScopeName } from "~/hooks/use-conversation-access";
import { useConversationFilter } from "~/components/conversations/filter/provider";
import { useMarkRead } from "~/hooks/use-mark-read";
import { usePlaces } from "~/hooks/use-places";
import { useRefreshConversation } from "~/hooks/use-refresh-conversation";
import { useTurnActions } from "~/hooks/use-turn-actions";
import { type Draft, draftText, messageBody } from "~/lib/conversations/attachments";
import { conversationApi, rejectionMessage } from "~/lib/api";
import { type PlaceChoice, placeOf, placePayload } from "~/lib/conversations/computers";
import {
  conversationEventsQuery,
  conversationKey,
  conversationQuery,
} from "~/lib/conversations/queries";
import {
  conversationMissing,
  conversationMissingDetail,
  emptyConversation,
  loadingConversation,
  notReadyTitle,
} from "~/lib/conversations/strings";
import {
  type Conversation,
  conversationTimeline,
  isPending,
  isUnstarted,
  withPendingPost,
} from "~/lib/conversations/timeline";
import { conversationUsage, type Usage } from "~/lib/conversations/usage";
import { dayTimeLabel, timestampLabel } from "~/lib/strings";
import { TextTooltip } from "~/components/text-tooltip";

type ThreadFactsProps = {
  readonly conversation: Conversation["conversation"];
  readonly usage: Usage | undefined;
};

const ThreadFacts = ({ conversation, usage }: ThreadFactsProps) => {
  const scope = useScopeName(conversation.scope);
  const started = DateTime.formatIso(conversation.createdAt);
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-sm text-muted-foreground">
      <PageFact
        icon={conversation.scope._tag === "Instance" ? SquaresFourIcon : KanbanIcon}
        title="Scope"
      >
        {scope}
      </PageFact>
      <PageFact
        icon={UserIcon}
        title="Started by"
        trailing={
          <TextTooltip text={timestampLabel(started)}>
            <time dateTime={started} className="font-mono text-xs tabular-nums">
              {dayTimeLabel(started)}
            </time>
          </TextTooltip>
        }
      >
        {conversation.createdBy}
      </PageFact>
      {conversation.anchor._tag === "Some" && (
        <AnchorFact anchor={conversation.anchor.value} scope={conversation.scope} />
      )}
      <ConversationUsage usage={usage} />
    </div>
  );
};

const notReadyMessage = (cause: unknown) =>
  isApiError(cause, "conversation.supervisor_not_ready")
    ? { title: notReadyTitle, message: cause.message }
    : { message: rejectionMessage(cause) };

type Post = Draft & { readonly place: PlaceChoice | undefined };

type ThreadBodyProps = {
  readonly id: ConversationId;
  readonly record: Conversation;
  readonly context: Usage["context"];
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
};

const ThreadBody = ({ id, record, context, composerRef }: ThreadBodyProps) => {
  const queryClient = useQueryClient();
  const member = useMember();
  const readOnly = useReadOnlyReason(record.conversation.scope);
  const events = useQuery(conversationEventsQuery(queryClient, id));
  const { keepRead } = useConversationFilter();
  useMarkRead(id, record, keepRead);
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<ReadonlyArray<File>>([]);
  const places = usePlaces();
  const [picked, setPicked] = useState<PlaceChoice>();
  const current = placeOf(record.conversation.place, member);
  const place = picked ?? current;
  // Only the member moves a conversation, so a message waits for their choice.
  const unplaced = place._tag === "Instance" && !places.instance.available;
  const timeline = conversationTimeline(record, events.data ?? []);
  const refresh = useRefreshConversation(id);
  const post = useMutation({
    mutationFn: async ({ place, ...draft }: Post) => {
      const body = await messageBody(id, draft);
      return conversationApi((client) =>
        client.postMessage({
          params: { conversation: id },
          payload: {
            body,
            format: defaultFormat,
            reply: { format: defaultFormat },
            // Without a choice, the conversation keeps its place.
            ...(place !== undefined && { place: placePayload(place) }),
          },
        }),
      );
    },
    onMutate: async (draft) => {
      await queryClient.cancelQueries({ queryKey: conversationKey(id) });
      const previous = queryClient.getQueryData<Conversation>(conversationKey(id));
      if (previous !== undefined && member !== undefined)
        queryClient.setQueryData(
          conversationKey(id),
          withPendingPost(previous, draftText(draft), member, DateTime.nowUnsafe()),
        );
      setDraft("");
      return { previous };
    },
    onError: (_error, { text }, context) => {
      if (context?.previous !== undefined)
        queryClient.setQueryData(conversationKey(id), context.previous);
      setDraft((current) => (current === "" ? text : current));
    },
    onSuccess: () => setFiles([]),
    onSettled: async (_posted, error, { place }) => {
      await refresh();
      // The conversation has this place now. A choice made since then is for the next message.
      if (error === null) setPicked((latest) => (latest === place ? undefined : latest));
    },
  });
  const { cancel, run } = useTurnActions(id);
  const failure = post.isError ? notReadyMessage(post.error) : undefined;
  const running = timeline.find(({ turn }) => turn.state._tag === "Running")?.turn;
  const canceling = (turn: TurnId) => cancel.isPending && cancel.variables === turn;
  return (
    <>
      <MessageScrollerProvider autoScroll defaultScrollPosition="end" scrollEdgeThreshold={8}>
        <MessageScroller className="min-h-0 flex-1">
          <MessageScrollerViewport aria-label="Messages">
            <MessageScrollerContent variant="conversation" className="mx-auto w-full max-w-3xl">
              {timeline.length === 0 ? (
                <TimelineEmpty>{emptyConversation}</TimelineEmpty>
              ) : (
                timeline.map((entry, index) => (
                  <TurnMessages
                    key={entry.turn.id}
                    entry={entry}
                    project={
                      record.conversation.scope._tag === "Project"
                        ? record.conversation.scope.project
                        : undefined
                    }
                    pending={isPending(entry.turn)}
                    own={member !== undefined && entry.turn.member.id === member.id}
                    canceling={canceling(entry.turn.id)}
                    acting={run.isPending && run.variables.entry.turn.id === entry.turn.id}
                    act={
                      readOnly === undefined &&
                      entry.turn.member.id === member?.id &&
                      (entry.turn.state._tag === "Waiting" || index === timeline.length - 1)
                        ? (action) => run.mutate({ entry, action })
                        : undefined
                    }
                    onInstance={places.instance.available}
                    cancel={
                      readOnly === undefined && !isPending(entry.turn) && isUnstarted(entry.turn)
                        ? () => cancel.mutate(entry.turn.id)
                        : undefined
                    }
                  />
                ))
              )}
              {events.isError && <ErrorAlert message={rejectionMessage(events.error)} />}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>
      <PanelFooter readOnly={readOnly} onComputer={current._tag === "Computer"}>
        <div className="space-y-3">
          {failure !== undefined && <ErrorAlert {...failure} />}
          {cancel.isError && <ErrorAlert message={rejectionMessage(cancel.error)} />}
          {run.isError && <ErrorAlert {...notReadyMessage(run.error)} />}
          {unplaced && <p className="text-sm text-muted-foreground">{sentence("choosePlace")}</p>}
          <PromptInput
            inputRef={composerRef}
            context={Option.fromNullishOr(context)}
            value={draft}
            change={setDraft}
            files={files}
            changeFiles={setFiles}
            sending={post.isPending}
            blocked={unplaced}
            send={(draft) => post.mutate({ ...draft, place: picked })}
            controls={<RunsOn places={places} value={place} change={setPicked} />}
            action={
              readOnly === undefined && running !== undefined
                ? {
                    kind: "stop",
                    busy: canceling(running.id),
                    run: () => cancel.mutate(running.id),
                  }
                : undefined
            }
          />
        </div>
      </PanelFooter>
    </>
  );
};

type ThreadProps = {
  readonly id: ConversationId;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly back: () => void;
};

/** One conversation: its title and facts, its turns, and the prompt input. */
export const Thread = ({ id, composerRef, back }: ThreadProps) => {
  const record = useQuery(conversationQuery(id));
  if (record.data === undefined)
    return (
      <PaneHeader
        back={back}
        title={record.isError ? conversationMissing : loadingConversation}
        aria-busy={!record.isError}
      >
        {record.isError ? (
          <p className="text-sm text-muted-foreground">
            {isApiError(record.error, "conversation.not_found")
              ? conversationMissingDetail
              : rejectionMessage(record.error)}
          </p>
        ) : (
          // The height of the facts line, so the header keeps its size when they arrive.
          <Skeleton className="h-5 w-56" />
        )}
      </PaneHeader>
    );
  const usage = conversationUsage(record.data.turns);
  return (
    <>
      <PaneHeader back={back} title={record.data.conversation.title}>
        <ThreadFacts conversation={record.data.conversation} usage={usage} />
      </PaneHeader>
      <ThreadBody id={id} record={record.data} context={usage?.context} composerRef={composerRef} />
    </>
  );
};
