import {
  type AgentSession,
  type AgentSessionEvent,
  AnswerWaitEnded,
  AnswerWaiting,
  BackgroundWorkUpdated,
  ChildSession,
  OperatorMessageRead,
  ParentSession,
  PoolRateLimitsUpdated,
  ProviderAnswered,
  ProviderRecovered,
  ProviderRetrying,
  ReasoningOutput,
  RoleSession,
  SessionFinished,
  SessionIdle,
  SessionResumed,
  SessionStarted,
  SessionTokensUpdated,
  TextOutput,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import { Schema, Struct } from "effect";
import { BrainView, brainView } from "./brain.ts";

const view = <const Fields extends Schema.Struct.Fields, const Shown extends Schema.Struct.Fields>(
  source: { readonly identifier: string; readonly fields: Fields },
  shown: Shown,
) =>
  Schema.Struct(Struct.assign(source.fields, shown)).annotate({
    identifier: `${source.identifier}View`,
  });

const withBrain = { brain: BrainView };

/** A session as clients show it: with the view of its brain. */
export const SessionView = Schema.Union([
  view(ParentSession, withBrain),
  view(ChildSession, withBrain),
  view(RoleSession, withBrain),
]);
export type SessionView = typeof SessionView.Type;

/** Returns the view of `session`. */
export const sessionView = (session: AgentSession): SessionView => ({
  ...session,
  brain: brainView(session.brain),
});

const withSession = { session: SessionView };

/** The view of the event that carries a session's usage. */
export const SessionTokensView = view(SessionTokensUpdated, withSession);

/** A session event as clients show it: with the view of its session. */
export const SessionEventView = Schema.Union([
  view(SessionStarted, withSession),
  view(TextOutput, withSession),
  view(ReasoningOutput, withSession),
  view(ToolStarted, withSession),
  view(ToolFinished, withSession),
  view(PoolRateLimitsUpdated, withSession),
  view(SessionFinished, withSession),
  view(SessionIdle, withSession),
  view(SessionResumed, withSession),
  view(AnswerWaiting, withSession),
  view(AnswerWaitEnded, withSession),
  view(BackgroundWorkUpdated, withSession),
  view(OperatorMessageRead, withSession),
  SessionTokensView,
  view(ProviderRetrying, withSession),
  view(ProviderRecovered, withSession),
  view(ProviderAnswered, withSession),
]);
export type SessionEventView = typeof SessionEventView.Type;

/** Returns the view of `event`. */
export const sessionEventView = (event: AgentSessionEvent): SessionEventView => ({
  ...event,
  session: sessionView(event.session),
});
