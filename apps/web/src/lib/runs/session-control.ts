import {
  ChildTarget,
  type OperatorAction,
  ParentTarget,
  Release,
  type SessionTarget,
  Steer,
} from "@usine/core/attempt/channel";
import { resumeMessage } from "~/lib/runs/strings";
import type { Chapter, ReaderDocument } from "~/lib/runs/transcript/document/model";
import type { TranscriptSession } from "~/lib/runs/transcript/model";

// `packages/core/test/fixtures/run-message-box.json` lists the states, which the desktop app reads
// too.

/**
 * Returns whether the session does nothing until the operator acts: it is paused, or its turn ended
 * under a Hold, which an `OperatorMessage` from the API places.
 */
export const sessionWaits = ({
  paused,
  held,
  idle,
}: Pick<TranscriptSession, "paused" | "held" | "idle">): boolean => paused || (held && idle);

/**
 * Returns the requests, in their order, that give the session a message and let the run go on
 * without the operator. The Release ends the Hold of the turn that reads the message.
 */
export const messageActions = (
  { held }: Pick<TranscriptSession, "held">,
  message: string,
): ReadonlyArray<OperatorAction> => [Steer.make({ message }), ...(held ? [Release.make()] : [])];

/**
 * Returns the requests, in their order, that let a session that waits go on.
 *
 * A Release ends the session with its last answer, so it goes alone only when that answer is the
 * report. A reply to the operator isn't one, so the session gets a message first. Only a message
 * ends a pause.
 */
export const resumeActions = ({
  paused,
  held,
  answeredOperator,
}: Pick<
  TranscriptSession,
  "paused" | "held" | "answeredOperator"
>): ReadonlyArray<OperatorAction> =>
  paused || answeredOperator ? messageActions({ held }, resumeMessage) : [Release.make()];

export const sessionTarget = ({ session }: TranscriptSession): SessionTarget =>
  session._tag === "ParentSession"
    ? ParentTarget.make()
    : ChildTarget.make({ sessionId: session.id });

/** The attempt, and the session in it, that the operator chose in the outline. */
interface ChosenSession {
  readonly attemptId: Chapter["attemptId"];
  readonly sessionKey: string | null;
}

/**
 * Returns the live session that the message box addresses: the chosen one, or else the parent, or
 * the child that was active last. Returns `undefined` when no agent runs.
 */
export const messagedSession = (
  document: ReaderDocument,
  chosen: ChosenSession | null,
): TranscriptSession | undefined => {
  const live = [...document.chapters].reverse().find((chapter) => chapter.live);
  const sessions = (live?.sessions ?? []).filter(
    ({ status, session }) => status === "Live" && session._tag !== "RoleSession",
  );
  return (
    (chosen?.attemptId === live?.attemptId
      ? sessions.find(({ key }) => key === chosen?.sessionKey)
      : undefined) ??
    sessions.find(({ session }) => session._tag === "ParentSession") ??
    [...sessions].sort((left, right) => right.latestSequence - left.latestSequence)[0]
  );
};
