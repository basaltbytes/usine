import {
  attachedMessageText,
  isAttachedMessage,
  MessageBody,
  MessageSequence,
  type Turn,
  type TurnEvent,
} from "@usine/core/conversation";
import { coreMessage } from "@usine/api/messages";
import { sessionEventView, sessionView } from "@usine/api/session";
import { Option, Schema } from "effect";
import { isGrantable } from "../operator/operations/permissions.ts";
import type { GrantEntry, RequestEntry } from "./permissions/permissions.ts";
import {
  type ConversationArchive,
  type ConversationSummary,
  lastActivity,
  type ReadMarker,
} from "./model.ts";
import {
  conversationFieldsView,
  placeView,
  type TurnEventView,
  TurnView,
  PREVIEW_LENGTH,
  ConversationArchiveView,
  ConversationSummaryView,
  ReadMarkerView,
  PermissionRequestView,
  StandingGrantView,
} from "@usine/api/conversation";

/**
 * Returns the notice of a turn that had no session to reopen, or null for another turn and while
 * a running turn's new session isn't confirmed.
 */
const restartNotice = ({ restarted, state }: Turn) => {
  switch (restarted) {
    case undefined:
      return null;
    case "starting":
      return state._tag === "Running" ? null : coreMessage("conversation.session_unconfirmed", {});
    case "replayed":
      return coreMessage("conversation.session_restarted", {});
    case "omitted":
      return coreMessage("conversation.session_restarted_without_messages", {});
  }
};

/**
 * Returns the state of `turn` as its readers see it. The folders of a session on a member's computer
 * stay private, since they can name the member's account there.
 */
const stateView = ({ place, state }: Turn): (typeof TurnView.Type)["state"] => {
  if (state._tag !== "Succeeded" && state._tag !== "Failed" && state._tag !== "Canceled")
    return state;
  const usage = Option.map(state.usage, (event) => ({
    ...event,
    session: sessionView(event.session),
  }));
  if (state._tag !== "Succeeded" || place._tag !== "Computer") return { ...state, usage };
  const { cwd: _cwd, home: _home, ...session } = state.session;
  return { ...state, usage, session: { ...session, home: Option.none() } };
};

/** Returns the API view of `turn`. */
export const turnView = (turn: Turn): typeof TurnView.Type => ({
  id: turn.id,
  conversation: turn.conversation,
  member: turn.member,
  message: turn.message,
  reply: turn.reply,
  queuedAt: turn.queuedAt,
  place: placeView(turn.place),
  ranOn: Option.getOrNull(turn.ranOn),
  state: stateView(turn),
  notice: restartNotice(turn),
});

/**
 * Returns `entry` as the conversation's readers see it, without the harness's saved session, whose
 * folders can name the account of the member on whose computer the turn ran.
 */
export const eventView = (entry: TurnEvent): TurnEventView => {
  const event = sessionEventView(entry.event);
  return {
    ...entry,
    event: event._tag === "SessionStarted" ? { ...event, harnessSession: Option.none() } : event,
  };
};

const isText = Schema.is(Schema.String);

/**
 * Returns `body` as one line of plain text, at most `PREVIEW_LENGTH` characters, or an empty
 * string for a body that isn't text.
 */
const previewOf = (body: MessageBody): string => {
  const text = (
    isText(body)
      ? body
      : isAttachedMessage(body)
        ? attachedMessageText(body.text, body.attachments)
        : ""
  )
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replaceAll(/[*_`#>~]+/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();
  return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 1).trimEnd()}…`;
};

/** Returns the list row of `summary`. */
export const summaryView = (summary: ConversationSummary): typeof ConversationSummaryView.Type => ({
  conversation: conversationFieldsView(summary.conversation),
  lastTurn: Option.getOrNull(Option.map(summary.lastTurn, turnView)),
  running: summary.running,
  lastMessage: Option.match(summary.lastMessage, {
    onNone: () => MessageSequence.make(1),
    onSome: ({ sequence }) => sequence,
  }),
  lastActivity: lastActivity(summary),
  preview: Option.match(summary.lastMessage, {
    onNone: () => "",
    onSome: ({ body }) => previewOf(body),
  }),
  unread: Option.getOrNull(summary.unread),
  archived: Option.getOrNull(summary.archived),
});

/** Returns the API view of `marker`, without the member it belongs to. */
export const readMarkerView = (marker: ReadMarker): typeof ReadMarkerView.Type => ({
  conversation: marker.conversation,
  through: marker.through,
  readAt: marker.at,
});

/** Returns the API view of `archive`, without the member it belongs to. */
export const archiveView = (archive: ConversationArchive): typeof ConversationArchiveView.Type => ({
  conversation: archive.conversation,
  through: archive.through,
  at: archive.at,
});

/** Returns the API view of `request`. */
export const requestView = ({
  request,
  answerable,
}: RequestEntry): typeof PermissionRequestView.Type => ({
  id: request.id,
  conversation: request.conversation,
  turn: request.turn,
  toolCall: Option.getOrNull(request.toolCall),
  operation: request.call.operation,
  summary: request.call.summary,
  arguments: request.call.arguments,
  target: request.call.target,
  project: request.call.scope._tag === "Project" ? request.call.scope.project : null,
  permission: request.call.permission,
  grantable: isGrantable(request.call),
  requestedAt: request.requestedAt,
  state: request.state,
  reportedIn: Option.getOrNull(request.reportedIn),
  answerable,
});

/** Returns the API view of `entry`. */
export const grantView = ({
  grant,
  applies,
  revocable,
}: GrantEntry): typeof StandingGrantView.Type => ({
  id: grant.id,
  operation: grant.operation,
  summary: grant.summary,
  project: grant.project,
  member: grant.member,
  request: grant.request,
  createdAt: grant.createdAt,
  lastUsedAt: Option.getOrNull(grant.lastUsedAt),
  revoked: Option.getOrNull(grant.revoked),
  applies,
  revocable,
});
