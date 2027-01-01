import { instancePlace } from "@usine/core/computer";
import {
  defaultFormat,
  MemberMessage,
  MessageBody,
  MessageSequence,
  type OutcomesMessage,
  Queued,
  type SupervisorMessage,
  TurnId,
  type TurnMember,
} from "@usine/core/conversation";
import type {
  ConversationView,
  PermissionRequestView,
  TurnEventView,
  TurnView,
} from "@usine/api/conversation";
import { Array as Arr, type DateTime, Option, Schema } from "effect";
import type { ToolCall } from "~/lib/runs/transcript/model";

export type Conversation = typeof ConversationView.Type;
export type Turn = typeof TurnView.Type;
export type PermissionRequest = typeof PermissionRequestView.Type;

type TextStep = { readonly _tag: "Text"; readonly key: string; readonly text: string };

/** A permission request of a turn, at the place of the tool call that made it. */
interface RequestStep {
  readonly _tag: "Request";
  readonly key: string;
  readonly request: PermissionRequest;
}

type GroupRow =
  | { readonly _tag: "Reasoning"; readonly key: string; readonly text: string }
  | { readonly _tag: "Tool"; readonly call: ToolCall };

/** One step of a turn's activity, in the order the session reported it. */
type Activity = TextStep | RequestStep | GroupRow;

/** Reasoning and tool calls between messages or permission requests. */
export interface ToolGroupStep {
  readonly _tag: "Tools";
  /** The first row identifies the group as more events arrive. */
  readonly key: string;
  readonly rows: ReadonlyArray<GroupRow>;
  readonly calls: ReadonlyArray<ToolCall>;
}

/** A text of a turn, a permission request, or the tool calls between two of them. */
export type TurnStep = TextStep | RequestStep | ToolGroupStep;

/**
 * A member message, or the outcomes of the previous turn's permission requests, what its turn
 * did, and the supervisor's answer once there is one.
 */
export interface TurnEntry {
  readonly turn: Turn;
  readonly message: MemberMessage | undefined;
  readonly outcomes: OutcomesMessage | undefined;
  readonly activity: ReadonlyArray<TurnStep>;
  readonly latestReasoning: string | undefined;
  readonly reply: SupervisorMessage | undefined;
  /** Whether an earlier turn of the conversation is queued, waiting, or running. */
  readonly behind: boolean;
}

/** Returns whether `turn` hasn't started: queued, or waiting for its computer. */
export const isUnstarted = (turn: Turn): boolean =>
  turn.state._tag === "Queued" || turn.state._tag === "Waiting";

/** Returns whether `turn` hasn't ended. */
export const isOpen = (turn: Turn): boolean => isUnstarted(turn) || turn.state._tag === "Running";

const isMember = (message: Conversation["messages"][number]): message is MemberMessage =>
  message.role === "member";
const isSupervisor = (message: Conversation["messages"][number]): message is SupervisorMessage =>
  message.role === "supervisor";
const isOutcomes = (message: Conversation["messages"][number]): message is OutcomesMessage =>
  message.role === "usine";

const requestStep = (request: PermissionRequest): RequestStep => ({
  _tag: "Request",
  key: `request:${request.id}`,
  request,
});

/**
 * Returns the session events of `turn` as text, reasoning, tool calls, and permission requests, each tool
 * call paired by `callId`. A request takes the place of the tool call that made it; a request
 * whose call isn't among the events comes last.
 */
const turnActivity = (
  turn: Turn,
  events: ReadonlyArray<TurnEventView>,
  requests: ReadonlyArray<PermissionRequest>,
): ReadonlyArray<Activity> => {
  const activity: Array<Activity> = [];
  const calls = new Map<string, number>();
  const byCall = new Map(
    requests.flatMap((request) =>
      request.toolCall === null ? [] : [[request.toolCall, request] as const],
    ),
  );
  const placed = new Set<string>();
  for (const { sequence, event } of events) {
    if (event._tag === "TextOutput")
      activity.push({ _tag: "Text", key: `${turn.id}:${sequence}`, text: event.text });
    else if (event._tag === "ReasoningOutput")
      activity.push({
        _tag: "Reasoning",
        key: `reasoning:${turn.id}:${sequence}`,
        text: event.text,
      });
    else if (event._tag === "ToolStarted" || event._tag === "ToolFinished") {
      const request = byCall.get(event.callId);
      if (request !== undefined) {
        if (!placed.has(request.id)) activity.push(requestStep(request));
        placed.add(request.id);
      } else if (event._tag === "ToolStarted") {
        calls.set(event.callId, activity.length);
        activity.push({
          _tag: "Tool",
          call: {
            key: `${turn.id}:${event.callId}`,
            name: event.tool,
            start: Option.some({ input: event.input }),
            state: { _tag: turn.state._tag === "Running" ? "Running" : "Stopped" },
          },
        });
      } else {
        const index = calls.get(event.callId);
        const started = index === undefined ? undefined : activity[index];
        const state = {
          _tag: event.isError ? ("Error" as const) : ("Finished" as const),
          output: event.output,
        };
        if (started?._tag === "Tool" && index !== undefined)
          activity[index] = { _tag: "Tool", call: { ...started.call, state } };
        else
          activity.push({
            _tag: "Tool",
            call: {
              key: `${turn.id}:${event.callId}`,
              name: event.tool,
              start: Option.none(),
              state,
            },
          });
      }
    }
  }
  for (const request of requests) if (!placed.has(request.id)) activity.push(requestStep(request));
  return activity;
};

/** Folds consecutive reasoning and tool calls without moving a permission request. */
const groupActivity = (activity: ReadonlyArray<Activity>): ReadonlyArray<TurnStep> => {
  const steps: Array<TurnStep> = [];
  let rows: Array<GroupRow> = [];
  const flush = () => {
    const first = rows[0];
    if (first === undefined) return;
    const key = first._tag === "Tool" ? first.call.key : first.key;
    steps.push({
      _tag: "Tools",
      key: `tools:${key}`,
      rows,
      calls: rows.flatMap((row) => (row._tag === "Tool" ? [row.call] : [])),
    });
    rows = [];
  };
  for (const step of activity) {
    if (step._tag === "Tool" || step._tag === "Reasoning") rows.push(step);
    else {
      flush();
      steps.push(step);
    }
  }
  flush();
  return steps;
};

/**
 * Returns the conversation as turns in message order: each with its member message or outcomes
 * message, its activity as texts, permission requests, and groups of tool calls, and its answer.
 * A text that repeats the answer is left out, so the answer shows once.
 */
export const conversationTimeline = (
  conversation: Conversation,
  events: ReadonlyArray<TurnEventView>,
): ReadonlyArray<TurnEntry> => {
  const turns = [...conversation.turns].sort((left, right) => left.message - right.message);
  return turns.map((turn, index) => {
    const reply = conversation.messages
      .filter(isSupervisor)
      .find((entry) => entry.turn === turn.id);
    const answer = reply === undefined ? undefined : bodyText(reply.body).trim();
    const activity = turnActivity(
      turn,
      events.filter((entry) => entry.turn === turn.id),
      conversation.requests.filter((request) => request.turn === turn.id),
    ).filter((step) => step._tag !== "Text" || step.text.trim() !== answer);
    const reasoning = Option.getOrUndefined(
      Arr.findLast(activity, (step) => step._tag === "Reasoning"),
    );
    return {
      turn,
      message: conversation.messages
        .filter(isMember)
        .find(({ sequence }) => sequence === turn.message),
      outcomes: conversation.messages
        .filter(isOutcomes)
        .find(({ sequence }) => sequence === turn.message),
      activity: groupActivity(activity),
      latestReasoning: reasoning?.text.trim().split(/\r?\n/u).at(-1)?.trim(),
      reply,
      behind: turns.slice(0, index).some(isOpen),
    };
  });
};

const isText = Schema.is(Schema.String);

/** Returns the text of a message body: a string as it is, any other value as indented JSON. */
export const bodyText = (body: MemberMessage["body"]): string =>
  isText(body) ? body : JSON.stringify(body, null, 2);

/** Returns the Markdown of a message whose body is Markdown text, or `undefined` otherwise. */
export const markdownBody = (
  message: MemberMessage | SupervisorMessage | OutcomesMessage,
): string | undefined =>
  message.format === "markdown" && isText(message.body) ? message.body : undefined;

const PENDING = "pending:";

/** Returns whether `turn` is the placeholder of a message that is still being sent. */
export const isPending = (turn: Turn): boolean => turn.id.startsWith(PENDING);

/** Returns `conversation` with `text` appended as a sent message whose turn is queued. */
export const withPendingPost = (
  conversation: Conversation,
  text: string,
  member: TurnMember,
  at: DateTime.Utc,
): Conversation => {
  const sequence = MessageSequence.make(
    Math.max(0, ...conversation.messages.map((message) => message.sequence)) + 1,
  );
  const turn = TurnId.make(`${PENDING}${sequence}`);
  const id = conversation.conversation.id;
  return {
    ...conversation,
    messages: [
      ...conversation.messages,
      MemberMessage.make({
        conversation: id,
        sequence,
        turn,
        format: defaultFormat,
        body: MessageBody.make(text),
        createdAt: at,
        role: "member",
        author: member.login,
      }),
    ],
    turns: [
      ...conversation.turns,
      {
        id: turn,
        conversation: id,
        member,
        message: sequence,
        reply: defaultFormat,
        queuedAt: at,
        place: instancePlace,
        ranOn: null,
        state: Queued.make({}),
        notice: null,
      },
    ],
  };
};
