import type { SessionEventView, SessionView } from "@usine/api/session";
import type { BackgroundWork, HarnessSession } from "@usine/core/agent/session";
import type { Harness } from "@usine/core/agent/brain";
import type { AttemptId } from "@usine/core/attempt";
import type { AttemptView } from "@usine/api/run";
import type { TranscriptEventView } from "@usine/api/transcript";
import { DateTime, Match, Option, type Schema } from "effect";
import { brainLine, clockLabel, durationLabel } from "~/lib/strings";
import { conflictingSalvageMessage, failureMessage } from "~/lib/runs/strings";
import {
  indexSessions,
  type SessionEvents,
  type InterventionRecord,
} from "~/lib/runs/transcript/sessions";

/** The display tone of a notice; `warning` means work may not be progressing. */
export type NoticeTone = "plain" | "warning" | "failed";

interface NoticeContent {
  readonly kind: "message" | "status";
  readonly label: string;
  readonly detail: string;
  readonly format: "markdown" | "plain";
  readonly tone: NoticeTone;
}

interface TranscriptPosition {
  readonly key: string;
  readonly attemptId: AttemptId;
  readonly sequence: TranscriptEventView["sequence"];
  /** The sequence of the newest event in this row, which can differ from `sequence`. */
  readonly latestSequence: TranscriptEventView["sequence"];
  readonly receivedAt: string;
}

type EventOf<Tag extends SessionEventView["_tag"]> = Extract<
  SessionEventView,
  { readonly _tag: Tag }
>;

/**
 * The source of a notice: a session event, a provider retry or recovery, a session's background
 * work, a server restart, an operator input receipt, or an Attempt envelope.
 */
type NoticeOrigin =
  | {
      readonly _tag: "Session";
      readonly session: SessionView;
      readonly event: Exclude<
        SessionEventView["_tag"],
        | "ReasoningOutput"
        | "ToolStarted"
        | "ToolFinished"
        | "ProviderRetrying"
        | "ProviderRecovered"
        | "BackgroundWorkUpdated"
      >;
    }
  | {
      readonly _tag: "Provider";
      readonly session: SessionView;
      readonly event: EventOf<"ProviderRetrying" | "ProviderRecovered">;
    }
  | {
      readonly _tag: "Background";
      readonly session: SessionView;
      /** A snapshot of the session's background work, or the finish that its wait limit caused. */
      readonly event: EventOf<"BackgroundWorkUpdated" | "SessionFinished">;
    }
  | { readonly _tag: "ServerRestart"; readonly session: SessionView }
  | { readonly _tag: "Operator"; readonly operator: string }
  | { readonly _tag: "Envelope"; readonly payload: TranscriptEventView["payload"] };

/** The session that queued an operator input until its current step ends. */
export type QueuedFor = "parent" | "child";
export type MessageDelivery = "parent" | "child" | "forwarded" | "not-acted-on";

/** A message or lifecycle notice in the conversation. */
export interface TranscriptNotice extends TranscriptPosition, NoticeContent {
  readonly _tag: "Notice";
  readonly origin: NoticeOrigin;
  /** The session that queued this operator input until its current step ends, or `null`. */
  readonly queued: QueuedFor | null;
  readonly delivery: MessageDelivery | null;
}

interface ToolStart {
  readonly receivedAt: string;
  readonly input: Schema.Json;
}

type ToolState =
  | { readonly _tag: "Running" | "Stopped" }
  | {
      readonly _tag: "Finished" | "Error";
      readonly receivedAt: string;
      readonly output: Schema.Json;
    };

/** What presenting a tool call reads, in a run's transcript or a conversation. */
export interface ToolCall {
  readonly key: string;
  readonly name: string;
  readonly start: Option.Option<{ readonly input: Schema.Json }>;
  readonly state:
    | { readonly _tag: "Running" | "Stopped" }
    | { readonly _tag: "Finished" | "Error"; readonly output: Schema.Json };
}

/** A tool call matched within its Attempt and session; `start` can come from outside the loaded page. */
export interface TranscriptTool extends TranscriptPosition {
  readonly _tag: "Tool";
  readonly name: string;
  readonly start: Option.Option<ToolStart>;
  readonly state: ToolState;
}

/** An entry in a conversation; a child section cannot contain another child section. */
export type TranscriptEntry = TranscriptNotice | TranscriptTool;

/** The status of a session, independent of its Attempt's success or failure. */
type SessionStatus = "Live" | "Finished" | "Stopped";

/** One session's activity, scoped to its Attempt so that retries do not share state. */
export interface TranscriptSession extends TranscriptPosition {
  readonly _tag: "Session";
  readonly session: SessionView;
  readonly harnessSession: Option.Option<HarnessSession>;
  readonly prompt: Option.Option<string>;
  readonly status: SessionStatus;
  readonly held: boolean;
  readonly paused: boolean;
  readonly idle: boolean;
  readonly entries: ReadonlyArray<TranscriptEntry>;
}

/** The parent conversation as a flat list, with one section per child session. */
export interface TranscriptProjection {
  readonly items: ReadonlyArray<TranscriptEntry | TranscriptSession>;
  readonly sessions: ReadonlyArray<TranscriptSession>;
  readonly terminalAttempts: ReadonlySet<AttemptId>;
}

const position = (
  event: Pick<TranscriptEventView, "sequence" | "receivedAt" | "attemptId">,
): TranscriptPosition => ({
  key: `event:${event.sequence}`,
  attemptId: event.attemptId,
  sequence: event.sequence,
  latestSequence: event.sequence,
  receivedAt: event.receivedAt,
});

const notice = (
  event: Pick<TranscriptEventView, "sequence" | "receivedAt" | "attemptId">,
  content: NoticeContent,
  origin: NoticeOrigin,
): TranscriptNotice => ({
  _tag: "Notice",
  ...position(event),
  ...content,
  origin,
  queued: null,
  delivery: null,
});

const workKinds = {
  command: " (command)",
  agent: " (agent)",
  other: "",
} satisfies Record<BackgroundWork["kind"], string>;

/**
 * Returns a snapshot of background work as text, for example `Background work: Watch CI
 * (command)`. An empty snapshot means that nothing runs; `None` means that it isn't reported.
 */
const backgroundWorkText = (work: EventOf<"BackgroundWorkUpdated">["work"]): string =>
  Option.match(work, {
    onNone: () => "Background work not reported",
    onSome: (running) =>
      running.length === 0
        ? "No background work"
        : `Background work: ${running
            .map(
              ({ id, kind, description }) =>
                `${description === "" ? id : description}${workKinds[kind]}`,
            )
            .join(", ")}`,
  });

/** Returns a retry count as text, for example `1 retry` or `27 retries`. */
export const retriesLabel = (retries: number): string =>
  `${retries} ${retries === 1 ? "retry" : "retries"}`;

const sessionEntries = (
  group: SessionEvents,
  status: SessionStatus,
  harnessLabel: (id: Harness) => string,
): ReadonlyArray<TranscriptEntry> => {
  const entries: Array<TranscriptNotice> = [];
  const tools = new Map<string, TranscriptTool>();
  /** Whether the session reported a snapshot of its background work before this event. */
  let snapshotSeen = false;
  for (const record of group.events) {
    const event = record.event;
    if (event._tag === "ReasoningOutput") continue;
    const at = { ...record, attemptId: group.attemptId };
    if (event._tag === "ToolStarted" || event._tag === "ToolFinished") {
      const key = JSON.stringify([group.attemptId, group.session.id, event.callId]);
      const previous = tools.get(key);
      const start = previous?.start ?? Option.none<ToolStart>();
      tools.set(key, {
        _tag: "Tool",
        ...position(at),
        key,
        sequence: previous?.sequence ?? record.sequence,
        receivedAt: previous?.receivedAt ?? record.receivedAt,
        name: event.tool,
        start:
          event._tag === "ToolStarted"
            ? Option.some({ receivedAt: record.receivedAt, input: event.input })
            : start,
        state:
          event._tag === "ToolFinished"
            ? {
                _tag: event.isError ? "Error" : "Finished",
                receivedAt: record.receivedAt,
                output: event.output,
              }
            : (previous?.state ?? { _tag: status === "Live" ? "Running" : "Stopped" }),
      });
      continue;
    }
    if (event._tag === "ProviderRetrying" || event._tag === "ProviderRecovered") {
      entries.push(
        notice(
          at,
          event._tag === "ProviderRetrying"
            ? {
                kind: "status",
                label: `${group.session.agent}: provider unreachable`,
                detail: event.message,
                format: "plain",
                tone: "warning",
              }
            : {
                kind: "status",
                label: `${group.session.agent}: provider reachable again`,
                detail: `After ${retriesLabel(event.retries)}`,
                format: "plain",
                tone: "plain",
              },
          { _tag: "Provider", session: group.session, event },
        ),
      );
      continue;
    }
    if (event._tag === "BackgroundWorkUpdated") {
      const first = !snapshotSeen;
      snapshotSeen = true;
      // A first snapshot in which nothing runs ends no work that the transcript showed. While the
      // session's earlier events aren't loaded, a snapshot that lists work can be among them.
      if (
        first &&
        group.earlierLoaded &&
        Option.exists(event.work, (running) => running.length === 0)
      )
        continue;
    }
    if (
      event._tag === "BackgroundWorkUpdated" ||
      (event._tag === "SessionFinished" && event.backgroundWaitLimitPassed)
    ) {
      entries.push(
        notice(
          at,
          event._tag === "BackgroundWorkUpdated"
            ? {
                kind: "status",
                label: `${group.session.agent} background work`,
                detail: backgroundWorkText(event.work),
                format: "plain",
                tone: "plain",
              }
            : {
                kind: "status",
                label: `${group.session.agent} finished`,
                detail: "usine returned the last answer before background work finished",
                format: "plain",
                tone: "warning",
              },
          { _tag: "Background", session: group.session, event },
        ),
      );
      continue;
    }
    if (event._tag === "SessionStarted" && event.serverRestarted === true) {
      entries.push(
        notice(
          at,
          {
            kind: "status",
            label: "Server restarted",
            detail: "",
            format: "plain",
            tone: "plain",
          },
          { _tag: "ServerRestart", session: group.session },
        ),
      );
      continue;
    }
    const content = Match.valueTags(event, {
      TextOutput: ({ text }): NoticeContent => ({
        kind: "message",
        label: group.session.agent,
        detail: text,
        format: "markdown",
        tone: "plain",
      }),
      SessionStarted: (): NoticeContent => ({
        kind: "status",
        label: `${group.session.agent} started`,
        detail: brainLine(group.session.brain, harnessLabel),
        format: "plain",
        tone: "plain",
      }),
      AnswerWaiting: (): NoticeContent => ({
        kind: "status",
        label: `${group.session.agent} answered`,
        detail: "Waiting for background work",
        format: "plain",
        tone: "plain",
      }),
      AnswerWaitEnded: (): NoticeContent => ({
        kind: "status",
        label: `${group.session.agent} stopped waiting for background work`,
        detail: "",
        format: "plain",
        tone: "plain",
      }),
      SessionIdle: (): NoticeContent => ({
        kind: "status",
        label: `${group.session.agent} idle`,
        detail: "Session open for operator input",
        format: "plain",
        tone: "plain",
      }),
      SessionResumed: (): NoticeContent => ({
        kind: "status",
        label: `${group.session.agent} resumed`,
        detail: "",
        format: "plain",
        tone: "plain",
      }),
      SessionFinished: (): NoticeContent => ({
        kind: "status",
        label: `${group.session.agent} finished`,
        detail: "",
        format: "plain",
        tone: "plain",
      }),
    });
    entries.push(
      notice(at, content, { _tag: "Session", session: group.session, event: event._tag }),
    );
  }
  return [...entries, ...tools.values()].sort((left, right) => left.sequence - right.sequence);
};

const messageDelivery = ({ payload }: InterventionRecord): MessageDelivery | null => {
  const { action, target } = payload.intervention;
  if (action._tag !== "OperatorMessage" && action._tag !== "Steer") return null;
  if (payload._tag === "InterventionRejected")
    return action._tag === "Steer" ? "not-acted-on" : null;
  if (Option.isSome(payload.state.forwardedTo)) return "forwarded";
  if (payload.state.queued) return null;
  return target._tag === "Parent" ? "parent" : "child";
};

const interventionNotice = (record: InterventionRecord): TranscriptNotice => {
  const { action, operator, target } = record.payload.intervention;
  const rejected = record.payload._tag === "InterventionRejected";
  const message = action._tag === "OperatorMessage" || action._tag === "Steer";
  const forwarded =
    record.payload._tag === "InterventionApplied" &&
    Option.isSome(record.payload.state.forwardedTo);
  const queued: QueuedFor | null =
    record.payload._tag === "InterventionApplied" && record.payload.state.queued
      ? target._tag === "Parent" && !forwarded
        ? "parent"
        : "child"
      : null;
  const released = `${operator} released the ${target._tag === "Parent" ? "parent" : "child"}`;
  const entry = notice(
    record,
    {
      kind: message ? "message" : "status",
      label: rejected
        ? `${operator} · not delivered`
        : message
          ? operator
          : action._tag === "Release"
            ? released
            : action._tag === "ReturnAnswer"
              ? `${operator} requested the waiting answer`
              : `${operator} paused the session`,
      detail: rejected
        ? `${message ? `${action.message}\n\n` : ""}${record.payload.message}`
        : message
          ? action.message
          : "",
      format: message ? "markdown" : "plain",
      tone: rejected ? "failed" : "plain",
    },
    { _tag: "Operator", operator },
  );
  return { ...entry, queued, delivery: messageDelivery(record) };
};

/**
 * Returns the conversation rows for `events`, without reading the clock. `earlierUnloaded` holds
 * the Attempts whose earlier events aren't loaded; `harnessLabel` names the harness of each
 * session that starts.
 */
export const projectTranscript = (
  events: ReadonlyArray<TranscriptEventView>,
  attempts: ReadonlyArray<AttemptView>,
  sessionState: ReadonlyArray<TranscriptEventView> = [],
  earlierUnloaded: ReadonlySet<AttemptId>,
  harnessLabel: (id: Harness) => string,
): TranscriptProjection => {
  const terminalAttempts = new Set(
    attempts.filter(({ outcome }) => outcome !== null).map(({ id }) => id),
  );
  // Terminal state comes from either the Attempt row or its final frame.
  for (const { attemptId, payload } of events) {
    if (payload._tag === "Final" || payload._tag === "Failed" || payload._tag === "Interrupted")
      terminalAttempts.add(attemptId);
  }
  const { groups, unmatched } = indexSessions(
    events,
    sessionState,
    terminalAttempts,
    earlierUnloaded,
  );
  const entries: Array<TranscriptEntry> = [];
  for (const record of [...events].sort((left, right) => left.sequence - right.sequence)) {
    const payload = record.payload;
    if (payload._tag === "InterventionApplied" || payload._tag === "InterventionRejected") {
      continue;
    }
    // Operator inputs are rendered from their delivery receipt, which has session and attribution.
    if (
      record.direction === "inbound" &&
      record.operator !== undefined &&
      payload._tag !== "Cancel"
    )
      continue;
    if (payload._tag === "SessionEvent") continue;
    entries.push(
      notice(
        record,
        Match.valueTags(payload, {
          Started: ({ parentModel, conflictingSalvage }): NoticeContent => ({
            kind: "status",
            label: "Attempt started",
            detail: [
              ...Option.toArray(parentModel),
              ...Option.toArray(Option.map(conflictingSalvage, conflictingSalvageMessage)),
            ].join(". "),
            format: "plain",
            tone: "plain",
          }),
          Final: ({ result }): NoticeContent => ({
            kind: "status",
            label: "Attempt finished",
            detail: result.message,
            format: "markdown",
            tone: "plain",
          }),
          Failed: ({ failure }): NoticeContent => ({
            kind: "status",
            label: "Attempt failed",
            detail: failureMessage(failure, harnessLabel),
            format: "plain",
            tone: "failed",
          }),
          Cancel: (): NoticeContent => ({
            kind: "status",
            label: "Cancel requested",
            detail: "Attempt stopping",
            format: "plain",
            tone: "plain",
          }),
          Interrupted: (): NoticeContent => ({
            kind: "status",
            label: "Interrupted",
            detail: "Attempt stopped",
            format: "plain",
            tone: "plain",
          }),
          Steer: ({ message }): NoticeContent => ({
            kind: "message",
            label: "Operator",
            detail: message,
            format: "markdown",
            tone: "plain",
          }),
          Interrupt: (): NoticeContent => ({
            kind: "status",
            label: "Interrupt requested",
            detail: "Sent by the operator",
            format: "plain",
            tone: "plain",
          }),
          OperatorMessage: ({ message }): NoticeContent => ({
            kind: "message",
            label: "Operator",
            detail: message,
            format: "markdown",
            tone: "plain",
          }),
          ReturnAnswer: (): NoticeContent => ({
            kind: "status",
            label: "Waiting answer requested",
            detail: "Sent by the operator",
            format: "plain",
            tone: "plain",
          }),
          Release: (): NoticeContent => ({
            kind: "status",
            label: "Released",
            detail: "Held child released by the operator",
            format: "plain",
            tone: "plain",
          }),
          WorkerUnresponsive: ({ worker, lastAnsweredAt, reason }): NoticeContent => ({
            kind: "status",
            label: `${worker} silent since ${lastAnsweredAt.pipe(DateTime.formatIso, clockLabel)}`,
            detail: reason,
            format: "plain",
            tone: "warning",
          }),
          WorkerResponsive: ({ worker, lastAnsweredAt, recovered }): NoticeContent => ({
            kind: "status",
            label: recovered ? `${worker} answering again` : `${worker} answering`,
            detail: recovered
              ? `Silent for ${durationLabel(
                  Date.parse(record.receivedAt) - DateTime.toEpochMillis(lastAnsweredAt),
                )}`
              : "",
            format: "plain",
            tone: "plain",
          }),
        }),
        { _tag: "Envelope", payload },
      ),
    );
  }
  const sessions: Array<TranscriptSession> = [];
  for (const [key, group] of groups) {
    sessions.push({
      _tag: "Session",
      ...position(group.first),
      key,
      latestSequence: group.latestSequence,
      session: group.session,
      harnessSession: group.harnessSession,
      prompt: group.prompt,
      status: group.status,
      held: group.status === "Live" && group.held,
      paused: group.status === "Live" && group.paused,
      idle: group.status === "Live" && group.idle,
      entries: [
        ...sessionEntries(group, group.status, harnessLabel),
        ...group.interventions.map((record) => interventionNotice(record)),
      ].sort((a, b) => a.sequence - b.sequence),
    });
  }
  entries.push(
    ...unmatched.map((record) => {
      const entry = interventionNotice(record);
      const target = record.payload.intervention.target;
      return {
        ...entry,
        label: `${entry.label} · ${target._tag === "Parent" ? "parent" : target.sessionId}`,
      };
    }),
  );
  return {
    sessions,
    terminalAttempts,
    items: [
      ...entries,
      ...sessions.flatMap<TranscriptEntry | TranscriptSession>((session) =>
        session.session._tag === "ChildSession" ? [session] : session.entries,
      ),
    ].sort((left, right) => left.sequence - right.sequence),
  };
};

/** Returns a label for the session's recorded activity, without inferring unrecorded thinking or success. */
export const sessionActivityLabel = (session: TranscriptSession): string => {
  if (session.status !== "Live") return session.status;
  if (session.paused) return "Paused";
  if (session.held) return session.idle ? "Held, waiting for input" : "Held, working";
  if (session.idle) return "Waiting for input";
  const tool = [...session.entries]
    .reverse()
    .find((entry) => entry._tag === "Tool" && entry.state._tag === "Running");
  return tool?._tag === "Tool" ? `Running ${tool.name}` : "Working";
};
