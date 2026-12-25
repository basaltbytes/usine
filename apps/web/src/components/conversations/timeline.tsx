import { DateTime } from "effect";
import {
  isAttachedMessage,
  type MemberMessage,
  type OutcomesMessage,
  type SupervisorMessage,
} from "@usine/core/conversation";
import type { ProjectId } from "@usine/core/project";
import { sentence } from "@usine/api/computer/sentences";
import type { ReactNode } from "react";
import { MessageAttachment } from "./attachment";
import { Markdown } from "~/components/markdown";
import { ReferenceScopeContext } from "~/components/references/scope";
import { StateMark, StatusBadge } from "~/components/status-badge";
import { Button } from "~/components/ui/button";
import { TwoStepButton } from "~/components/two-step-button";
import { Bubble, BubbleContent } from "~/components/ui/bubble";
import { Marker, MarkerContent } from "~/components/ui/marker";
import { Message, MessageContent, MessageFooter, MessageHeader } from "~/components/ui/message";
import { MessageScrollerItem } from "~/components/ui/message-scroller";
import { PermissionRequestBlock } from "~/components/conversations/permission-request";
import { ConversationToolGroup } from "~/components/conversations/tools";
import { ranOnLabel, type TurnAction, turnNotice } from "~/lib/conversations/computers";
import {
  canceledLabel,
  cancelingTurnLabel,
  cancelTurnLabel,
  confirmCancelLabel,
  failedLabel,
  failureReason,
  keepQueuedLabel,
  outcomesLabel,
  outcomesSpeaker,
  queuedBehindLabel,
  queuedLabel,
  runningLabel,
  supervisorSpeaker,
  unsentLabel,
} from "~/lib/conversations/strings";
import { bodyText, isOpen, markdownBody, type TurnEntry } from "~/lib/conversations/timeline";
import { dayTimeLabel, timestampLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";
import { TextTooltip } from "~/components/text-tooltip";

type SpeakerProps = {
  readonly speaker: string;
  readonly at: DateTime.Utc | undefined;
  readonly inset?: boolean;
};

const Speaker = ({ speaker, at, inset }: SpeakerProps) => {
  const instant = at === undefined ? undefined : DateTime.formatIso(at);
  return (
    <MessageHeader variant="metadata" inset={inset}>
      <span className="font-medium text-foreground">{speaker}</span>
      {instant !== undefined && (
        <TextTooltip text={timestampLabel(instant)}>
          <time dateTime={instant} className="font-mono font-normal tabular-nums">
            {dayTimeLabel(instant)}
          </time>
        </TextTooltip>
      )}
    </MessageHeader>
  );
};

type MessageTextProps = {
  readonly message: MemberMessage | SupervisorMessage | OutcomesMessage;
  readonly className?: string;
};

const MessageText = ({ message, className }: MessageTextProps) => {
  if (message.role === "member" && isAttachedMessage(message.body))
    return (
      <div className="space-y-2">
        {message.body.text !== "" &&
          (message.format === "markdown" ? (
            <Markdown className="text-md wrap-anywhere">{message.body.text}</Markdown>
          ) : (
            <p className="text-md whitespace-pre-wrap wrap-anywhere">{message.body.text}</p>
          ))}
        <div className="flex flex-wrap gap-2">
          {message.body.attachments.map((file) => (
            <MessageAttachment key={file.id} conversation={message.conversation} file={file} />
          ))}
        </div>
      </div>
    );
  const markdown = markdownBody(message);
  return markdown === undefined ? (
    <p className={cn("text-md whitespace-pre-wrap wrap-anywhere", className)}>
      {bodyText(message.body)}
    </p>
  ) : (
    <Markdown className={cn("text-md wrap-anywhere", className)}>{markdown}</Markdown>
  );
};

type TurnStateProps = {
  readonly entry: TurnEntry;
  readonly cancel: (() => void) | undefined;
  readonly canceling: boolean;
  readonly act: ((action: TurnAction) => void) | undefined;
  readonly acting: boolean;
  readonly onInstance: boolean;
};

const TurnState = ({ entry, cancel, canceling, act, acting, onInstance }: TurnStateProps) => {
  const { state } = entry.turn;
  const notice = turnNotice(entry.turn, new Date());
  const buttons =
    act === undefined
      ? []
      : (notice?.actions ?? []).flatMap((action) =>
          action === "cancel" || (action === "runOnInstance" && !onInstance) ? [] : [action],
        );
  const actions = buttons.map((action) => (
    <Button
      key={action}
      variant="outline"
      size="sm"
      className="pointer-coarse:h-11"
      disabled={acting || canceling}
      onClick={() => act?.(action)}
    >
      {sentence(action)}
    </Button>
  ));
  switch (state._tag) {
    case "Queued":
    case "Waiting":
      return (
        <MessageFooter variant="metadata" className="flex-wrap">
          <StatusBadge
            state="Queued"
            label={notice?.line ?? (entry.behind ? queuedBehindLabel : queuedLabel)}
          />
          {actions}
          {cancel !== undefined && state._tag === "Waiting" && (
            <Button
              variant="ghost"
              size="sm"
              className="pointer-coarse:h-11"
              disabled={acting || canceling}
              onClick={cancel}
            >
              {canceling ? cancelingTurnLabel : sentence("cancel")}
            </Button>
          )}
          {cancel !== undefined && state._tag === "Queued" && (
            <TwoStepButton
              label={cancelTurnLabel}
              keepLabel={keepQueuedLabel}
              confirmLabel={confirmCancelLabel}
              pendingLabel={cancelingTurnLabel}
              pending={canceling}
              confirm={cancel}
            />
          )}
        </MessageFooter>
      );
    case "Running":
      return (
        <MessageFooter variant="metadata" role="status">
          {entry.latestReasoning === undefined ? (
            <StatusBadge state="Running" label={runningLabel} />
          ) : (
            <>
              <StateMark state="Running" />
              <TextTooltip text={entry.latestReasoning} repeats>
                <span className="truncate">{entry.latestReasoning}</span>
              </TextTooltip>
            </>
          )}
        </MessageFooter>
      );
    case "Failed":
      return (
        <div className="rounded-lg border border-destructive/25 bg-destructive/8 px-3 pt-2 pb-2.5 text-sm">
          <p className="font-medium text-destructive">{failedLabel}</p>
          <p className="wrap-anywhere">{notice?.line ?? failureReason(state.failure)}</p>
          {actions.length > 0 && <div className="mt-2 flex flex-wrap gap-2">{actions}</div>}
        </div>
      );
    case "Canceled":
      return (
        <MessageFooter variant="flush">
          <StatusBadge state="Canceled" label={canceledLabel(state.by)} />
        </MessageFooter>
      );
    case "Succeeded":
      return null;
  }
};

type TurnMessagesProps = {
  readonly entry: TurnEntry;
  /** The conversation's project, or `undefined` on the instance; its board resolves references. */
  readonly project: ProjectId | undefined;
  /** Whether the turn's member message is still being sent. */
  readonly pending: boolean;
  /** Whether the signed-in member posted the turn's message, which aligns it to the end. */
  readonly own: boolean;
  /** Cancels the turn while it is queued, or `undefined` when the member may not cancel it. */
  readonly cancel: (() => void) | undefined;
  readonly canceling: boolean;
  /**
   * Moves the turn to the instance or posts its message again, or `undefined` when the turn isn't
   * the member's, or isn't the last one.
   */
  readonly act?: ((action: TurnAction) => void) | undefined;
  readonly acting?: boolean;
  /** Whether the instance takes the member's messages, which **Run on the instance** needs. */
  readonly onInstance?: boolean;
};

/**
 * Renders one turn as two messages, under its notice when it has one: the member's message, then the supervisor's texts, groups of
 * tool calls, state, and answer. The member's message is the scroll anchor while the answer
 * streams in. References in the turn's Markdown resolve in `project`, and source lines link to the
 * commits that the answer records.
 */
export const TurnMessages = ({
  entry,
  project,
  pending,
  own,
  cancel,
  canceling,
  act,
  acting = false,
  onInstance = false,
}: TurnMessagesProps) => {
  const ranOn = ranOnLabel(entry.turn.ranOn);
  const { message, outcomes, activity, reply } = entry;
  const align = own ? "end" : "start";
  return (
    <ReferenceScopeContext
      value={{ project, repository: undefined, sources: reply?.sources ?? [] }}
    >
      {entry.turn.notice !== null && (
        <MessageScrollerItem messageId={`${entry.turn.id}:notice`}>
          <Marker role="note">
            <MarkerContent>
              <Markdown className="text-xs text-muted-foreground">
                {entry.turn.notice.message}
              </Markdown>
            </MarkerContent>
          </Marker>
        </MessageScrollerItem>
      )}
      {outcomes !== undefined && (
        <MessageScrollerItem messageId={`${entry.turn.id}:outcomes`} scrollAnchor>
          <Message aria-label={outcomesLabel} role="group">
            <MessageContent spacing="compact">
              <Speaker speaker={outcomesSpeaker} at={outcomes.createdAt} inset={false} />
              <MessageText message={outcomes} className="text-sm text-muted-foreground" />
            </MessageContent>
          </Message>
        </MessageScrollerItem>
      )}
      {message !== undefined && (
        <MessageScrollerItem messageId={`${entry.turn.id}:message`} scrollAnchor>
          <Message align={align} aria-label={`Message from ${message.author}`} role="group">
            <MessageContent spacing="compact">
              <Speaker speaker={message.author} at={message.createdAt} />
              <Bubble variant="muted" align={align} className="max-w-[85%]">
                <BubbleContent variant="message" pending={pending}>
                  <MessageText message={message} />
                </BubbleContent>
              </Bubble>
              {pending && <MessageFooter variant="plain">{unsentLabel}</MessageFooter>}
            </MessageContent>
          </Message>
        </MessageScrollerItem>
      )}
      {!pending && (
        <MessageScrollerItem messageId={`${entry.turn.id}:reply`}>
          <Message aria-label="Answer" role="group" aria-busy={entry.turn.state._tag === "Running"}>
            <MessageContent spacing="relaxed">
              {(activity.length > 0 || reply !== undefined) && (
                <Speaker speaker={supervisorSpeaker} at={reply?.createdAt} inset={false} />
              )}
              {activity.length > 0 && (
                <div className="space-y-1">
                  {activity.map((step) =>
                    step._tag === "Tools" ? (
                      <ConversationToolGroup key={step.key} group={step} />
                    ) : step._tag === "Request" ? (
                      <PermissionRequestBlock key={step.key} request={step.request} />
                    ) : (
                      <Markdown
                        key={step.key}
                        mode={
                          entry.turn.state._tag === "Running" && step === activity.at(-1)
                            ? "streaming"
                            : "static"
                        }
                        className="py-1 text-md text-muted-foreground wrap-anywhere"
                      >
                        {step.text}
                      </Markdown>
                    ),
                  )}
                </div>
              )}
              {reply !== undefined && <MessageText message={reply} />}
              <TurnState
                entry={entry}
                cancel={cancel}
                canceling={canceling}
                act={act}
                acting={acting}
                onInstance={onInstance}
              />
              {ranOn !== undefined && !isOpen(entry.turn) && (
                <MessageFooter variant="metadata">{ranOn}</MessageFooter>
              )}
            </MessageContent>
          </Message>
        </MessageScrollerItem>
      )}
    </ReferenceScopeContext>
  );
};

type TimelineEmptyProps = { readonly children: ReactNode };

export const TimelineEmpty = ({ children }: TimelineEmptyProps) => (
  <MessageScrollerItem messageId="empty">
    <p className="text-sm text-muted-foreground">{children}</p>
  </MessageScrollerItem>
);
