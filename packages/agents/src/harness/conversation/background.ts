import {
  type AgentSession,
  AnswerWaiting,
  AnswerWaitEnded,
  type BackgroundWork,
  BackgroundWorkUpdated,
} from "@usine/core/agent/session";
import {
  Array as Arr,
  Data,
  DateTime,
  Duration,
  Effect,
  Equal,
  Fiber,
  Option,
  Predicate,
  Ref,
  type Scope,
  type Semaphore,
} from "effect";
import { type AgentSessionError, SessionOperationError } from "../../runtime.ts";
import type { SessionChannel } from "../session.ts";

/**
 * How long a session that answered waits for a turn after its background work ended, before it
 * returns its answer. A turn that starts later finds the session returned.
 */
export const BACKGROUND_TURN_GRACE = Duration.minutes(5);

/**
 * A timer that ends a wait for background work: `limit` at the configured limit, and `grace` once
 * `BACKGROUND_TURN_GRACE` passes after the work ended without a turn.
 */
export type WaitTimer = "limit" | "grace";

/** The running timers of a wait for background work. */
type WaitTimers = Readonly<Record<WaitTimer, Option.Option<Fiber.Fiber<void, unknown>>>>;

/**
 * The answer of the session's last turn, before the session returns it. `Waiting` waits for the
 * session's background work; `timers` holds the running timers that end that wait, which stop when
 * another answer replaces it or a turn drops it. `Kept` is an answer whose wait ended while the
 * operator supervised the session, kept without an idle report. `Idle` is the idle report under operator supervision. A Release returns a kept answer or
 * an idle report. `limitPassed` marks an answer whose wait for background work ended at its limit,
 * rather than when the work ended.
 */
export type Answer = Data.TaggedEnum<{
  Waiting: {
    readonly message: string;
    readonly timers: WaitTimers;
    /** When the wait started, which its limit counts from. */
    readonly since: DateTime.Utc;
  };
  Kept: { readonly message: string; readonly limitPassed: boolean };
  Idle: { readonly message: string; readonly limitPassed: boolean };
}>;
export const Answer = Data.taggedEnum<Answer>();

/**
 * The log text for an answer whose wait for background work ended at its limit, if `limitPassed`,
 * or after the work ended: why the wait ended, and the answer that it kept.
 */
export const waitEnded = (limitPassed: boolean) =>
  limitPassed
    ? {
        why: "Session's background work outlasted the wait limit",
        kept: "the answer whose wait limit passed",
      }
    : {
        why: "Session's background work ended and no turn started",
        kept: "the answer kept after its background work ended",
      };

/** An answer that a reported turn or accepted input replaced before a model turn confirmed it. */
interface DroppedAnswer {
  readonly answer: Answer;
  /** Whether the session was paused when accepted input replaced the answer. */
  readonly paused: boolean;
}

/** The part of a conversation's state that its wait for background work reads and changes. */
export interface WaitState {
  readonly held: boolean;
  readonly paused: boolean;
  /** The answer that the session hasn't returned; a later answer replaces it. */
  readonly answer: Option.Option<Answer>;
  /**
   * The answer that a reported turn or accepted input dropped, until a model turn confirms it. It
   * returns if that turn ends without a model turn, or the harness cancels the input.
   */
  readonly dropped: Option.Option<DroppedAnswer>;
  /**
   * Whether the harness accepted input that starts a turn which no model turn confirms yet. Only
   * `limit` then ends a wait.
   */
  readonly turnRequested: boolean;
  /** Whether the session's last report was `SessionIdle`, which a `SessionResumed` ends. */
  readonly idleReported: boolean;
  /** The latest snapshot of the session's background work, or `None` if the harness doesn't report it. */
  readonly background: Option.Option<ReadonlyArray<BackgroundWork>>;
}

interface WaitOptions<S extends WaitState> {
  readonly session: AgentSession;
  readonly channel: SessionChannel;
  readonly state: Ref.Ref<S>;
  /** The conversation's lock. A timer that ends a wait takes it. */
  readonly mutex: Semaphore.Semaphore;
  /** The conversation's scope, where the timers run. */
  readonly scope: Scope.Scope;
  /**
   * Applies `f` to the state and returns the state before it, stopping the timers of a waiting
   * answer that `f` replaces or drops, except `running`.
   */
  readonly transition: (f: (current: S) => S, running?: WaitTimer) => Effect.Effect<S>;
  /** Returns `message`, or keeps it as the idle report under operator supervision. */
  readonly finish: (
    message: string,
    limitPassed?: boolean,
  ) => Effect.Effect<void, AgentSessionError>;
  /** The minutes that a session that answered waits for its background work, or `None`. */
  readonly maxBackgroundWaitMinutes: Option.Option<number>;
}

/**
 * The wait of a conversation's answer for the session's background work: its limit, its grace
 * period after the work ended, and the snapshots that the adapter reports.
 */
export const backgroundWait = <S extends WaitState>(options: WaitOptions<S>) => {
  const { session, channel, state, mutex, scope, transition, finish } = options;
  /**
   * The wait for background work after an answer, or `None` for no limit. The limit is kept in
   * memory, so a session that was already waiting when the orchestrator restarted has none.
   */
  const backgroundWaitLimit = Option.map(options.maxBackgroundWaitMinutes, Duration.minutes);
  const limitText = Option.match(backgroundWaitLimit, {
    onNone: () => "none",
    onSome: Duration.format,
  });
  /** The log fields that name the session's background work and the wait limit. */
  const backgroundFields = Effect.map(Ref.get(state), ({ background }) => ({
    sessionId: session.id,
    backgroundWorkIds: Option.getOrUndefined(
      Option.map(background, (work) => work.map(({ id }) => id)),
    ),
    limit: limitText,
  }));

  /** Replaces a timer of the waiting answer; the wait stays the same. */
  const setTimer = (timer: WaitTimer, fiber: WaitTimers[WaitTimer]) =>
    Ref.update(state, (current) => ({
      ...current,
      answer: Option.map(current.answer, (answer) =>
        Answer.$is("Waiting")(answer)
          ? Answer.Waiting({ ...answer, timers: { ...answer.timers, [timer]: fiber } })
          : answer,
      ),
    }));

  /**
   * Ends the wait under the conversation lock when a timer passes or an operator asks for the
   * answer. Once operator input requested a turn, whose answer replaces the waiting one, only the
   * limit ends the wait. The limit passed only if the latest snapshot still lists work. Finishes
   * with the waiting answer if the session is neither held nor paused. Otherwise keeps the answer,
   * without reporting the session idle, for a later Release or for the recovery after a process
   * restart. An answer that replaces or drops the waiting one stops its timers under the mutex, so
   * a timer that gets the mutex ends its own wait.
   */
  const endWait = Effect.fn("SessionConversation.endWait")(function* (
    endedBy: WaitTimer | "operator",
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id, endedBy });
    const { answer, held, paused, background, turnRequested } = yield* Ref.get(state);
    const waiting = Option.filter(answer, Answer.$is("Waiting"));
    if (Option.isNone(waiting) || (endedBy !== "limit" && turnRequested)) {
      const reason = Option.isNone(waiting)
        ? "This session has no waiting answer"
        : "Operator input has already requested a new turn";
      if (endedBy !== "operator") {
        yield* setTimer(endedBy, Option.none());
        yield* Effect.logInfo("A passed wait timer returns no answer", {
          sessionId: session.id,
          endedBy,
          reason,
        });
        return;
      }
      yield* Effect.logInfo("Return answer rejected", { sessionId: session.id, reason });
      return yield* SessionOperationError.make({
        operation: "steer",
        sessionId: Option.some(session.id),
        message: reason,
        cause: new Error(reason),
      });
    }
    const { message } = waiting.value;
    const limitPassed = endedBy !== "grace" && !Option.exists(background, Arr.isReadonlyArrayEmpty);
    const why =
      endedBy === "operator"
        ? "The operator requested the waiting answer"
        : waitEnded(limitPassed).why;
    const fields = {
      ...(yield* backgroundFields),
      endedBy,
      grace: Duration.format(BACKGROUND_TURN_GRACE),
    };
    const running = endedBy === "operator" ? undefined : endedBy;
    if (held || paused) {
      yield* transition(
        (current) => ({
          ...current,
          answer: Option.some(Answer.Kept({ message, limitPassed })),
        }),
        running,
      );
      yield* channel.emit(AnswerWaitEnded.make({ session }));
      yield* Effect.logInfo(
        `${why}; the operator's Hold or pause keeps its answer until a Release`,
        fields,
      );
      return;
    }
    yield* transition((current) => ({ ...current, answer: Option.none() }), running);
    yield* (limitPassed ? Effect.logWarning : Effect.logInfo)(
      `${why}; returning its answer`,
      fields,
    );
    yield* finish(message, limitPassed);
  });

  /** Starts `timer`, which ends the waiting answer once `after` passes. The caller holds the mutex. */
  const startTimer = (timer: WaitTimer, after: Duration.Duration) =>
    Effect.sleep(after).pipe(
      Effect.andThen(mutex.withPermits(1)(endWait(timer))),
      Effect.forkIn(scope),
    );

  /**
   * Waits for background work after `answer`, which replaces the unreturned answer. With a
   * configured limit, returns `answer` once the limit passes since `started`, or since now. If the
   * operator holds the session when the wait ends, a Release returns `answer` instead, and a paused
   * session stays open until the operator's next message. The caller holds the mutex.
   */
  const awaitBackgroundWork = Effect.fn("SessionConversation.awaitBackgroundWork")(function* (
    answer: string,
    started?: DateTime.Utc,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const now = yield* DateTime.now;
    const since = started ?? now;
    const limit = yield* Option.match(backgroundWaitLimit, {
      onNone: () => Effect.succeedNone,
      onSome: (after) =>
        Effect.asSome(
          startTimer(
            "limit",
            Duration.max(Duration.zero, Duration.subtract(after, DateTime.distance(since, now))),
          ),
        ),
    });
    yield* transition((current) => ({
      ...current,
      answer: Option.some(
        Answer.Waiting({
          message: answer,
          timers: { limit, grace: Option.none() },
          since,
        }),
      ),
      dropped: Option.none(),
      turnRequested: false,
    }));
    yield* channel.emit(AnswerWaiting.make({ session, since }));
    yield* Effect.flatMap(backgroundFields, (fields) =>
      Effect.logInfo("Session is waiting for its background work", fields),
    );
  });

  /**
   * Ends the wait for background work and logs `reason` for the answer that it drops and each timer
   * that it stops. A started turn also drops the answer that an ended wait kept for a Release; a process
   * restart keeps it, so that the recovery reports it. A turn that is only reported leaves the
   * dropped answer for `skipTurn`. The caller holds the mutex.
   */
  const cancelWait = Effect.fn("SessionConversation.cancelWait")(function* (
    reason: "turn started" | "turn reported" | "process restarted",
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const reported = reason === "turn reported";
    const { answer, dropped } = yield* transition((current) => ({
      ...current,
      answer: Option.filter(
        current.answer,
        ({ _tag }) => _tag === "Idle" || (_tag === "Kept" && reason === "process restarted"),
      ),
      dropped: reported
        ? current.answer.pipe(
            Option.filter(Predicate.not(Answer.$is("Idle"))),
            Option.map((answer) => ({ answer, paused: false })),
            Option.orElse(() => current.dropped),
          )
        : Option.none(),
      turnRequested: false,
    }));
    const fields = { ...(yield* backgroundFields), reason };
    if (Option.isSome(dropped) && !reported)
      yield* Effect.logInfo("Session can no longer restore the answer that it dropped", {
        ...fields,
        answer: dropped.value.answer._tag,
      });
    if (Option.isNone(answer)) return;
    yield* Answer.$match(answer.value, {
      Waiting: (waiting) =>
        Effect.gen(function* () {
          yield* channel.emit(AnswerWaitEnded.make({ session }));
          yield* Effect.logInfo("Session dropped the answer that waits for its background work", {
            ...fields,
            restorable: reported,
          });
          if (Option.isSome(waiting.timers.limit))
            yield* Effect.logInfo(
              "Session cancelled the wait limit for its background work",
              fields,
            );
          if (Option.isSome(waiting.timers.grace))
            yield* Effect.logInfo(
              "Session cancelled the return of its answer after its background work ended",
              fields,
            );
        }),
      Kept: ({ limitPassed }) =>
        reason !== "process restarted"
          ? Effect.logInfo(
              `The session ${reason === "turn started" ? "started" : "reported"} a turn; dropping ${waitEnded(limitPassed).kept}`,
              fields,
            )
          : Effect.void,
      Idle: () => Effect.void,
    });
  });

  /** Starts the grace period of the waiting answer. The caller holds the mutex. */
  const startGrace = Effect.gen(function* () {
    const grace = yield* startTimer("grace", BACKGROUND_TURN_GRACE);
    yield* setTimer("grace", Option.some(grace));
    yield* Effect.logInfo(
      "Session's background work ended; it returns its answer unless a turn starts within the grace period",
      { ...(yield* backgroundFields), grace: Duration.format(BACKGROUND_TURN_GRACE) },
    );
  });

  /**
   * Applies `f` to the state for input that the harness accepted, which requests a turn: the turn
   * replaces a kept answer and an idle report, which `skipTurn` can restore. An answer that waits
   * stays until the turn starts, and the end of its grace period no longer returns it. Returns the
   * state before. The caller holds the mutex.
   */
  const requestTurn = (f: (current: S) => S) =>
    Effect.gen(function* () {
      const previous = yield* transition((current) => {
        const next = f(current);
        return {
          ...next,
          answer: Option.filter(next.answer, Answer.$is("Waiting")),
          dropped: next.answer.pipe(
            Option.filter(Predicate.not(Answer.$is("Waiting"))),
            Option.map((answer) => ({ answer, paused: current.paused })),
            Option.orElse(() => next.dropped),
          ),
          turnRequested: true,
          idleReported: false,
        };
      });
      if (Option.isSome(previous.answer))
        yield* Effect.logInfo(
          Answer.$match(previous.answer.value, {
            Waiting: () =>
              "The session's input requests a turn; the end of the grace period no longer returns the waiting answer",
            Kept: ({ limitPassed }) =>
              `The operator's input starts a turn; dropping ${waitEnded(limitPassed).kept}`,
            Idle: () => "The session's input starts a turn; dropping the idle report",
          }),
          { sessionId: session.id },
        );
      return previous;
    });

  /**
   * Records that the harness runs no turn, although it reported one or accepted input. If `unread`
   * counts no input that still starts a turn, the session returns to the answer from before: an
   * answer that waits can end with its grace period again, within its first limit, and a dropped
   * kept answer or idle report returns if no supervision keeps it. The session is paused again if
   * it was when the input replaced the answer. The caller holds the mutex.
   */
  const skipTurn = Effect.fn("SessionConversation.skipTurn")(function* (
    unread: Effect.Effect<number>,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const count = yield* unread;
    const { answer, dropped, turnRequested, background } = yield* Ref.get(state);
    if (Option.isNone(dropped) && !turnRequested) return;
    const fields = yield* backgroundFields;
    if (count > 0) {
      yield* Effect.logInfo("No turn runs yet; the session waits for the turn that input starts", {
        ...fields,
        unread: count,
      });
      return;
    }
    const workEnded = Option.exists(background, Arr.isReadonlyArrayEmpty);
    const { held, paused } = yield* Ref.updateAndGet(state, (current) => ({
      ...current,
      dropped: Option.none(),
      turnRequested: false,
      paused: current.paused || Option.exists(dropped, (before) => before.paused),
    }));
    if (Option.isNone(dropped)) {
      const waiting = Option.filter(answer, Answer.$is("Waiting"));
      yield* Effect.logInfo("The input that requested a turn ended without a model turn", {
        ...fields,
        waiting: Option.isSome(waiting),
      });
      if (workEnded && Option.exists(waiting, ({ timers }) => Option.isNone(timers.grace)))
        yield* startGrace;
      return;
    }
    yield* Effect.logInfo("No model turn ran; restoring the session's answer", {
      ...fields,
      answer: dropped.value.answer._tag,
      held,
      paused,
    });
    yield* Answer.$match(dropped.value.answer, {
      Waiting: ({ message, since }) =>
        awaitBackgroundWork(message, since).pipe(
          Effect.andThen(workEnded ? startGrace : Effect.void),
        ),
      Kept: (kept) =>
        held || paused
          ? Effect.asVoid(
              transition((current) => ({ ...current, answer: Option.some(Answer.Kept(kept)) })),
            )
          : finish(kept.message, kept.limitPassed),
      Idle: ({ message, limitPassed }) => finish(message, limitPassed),
    });
  });

  /**
   * Records `work` as the latest snapshot and reports it if it changed. During a wait, an empty
   * snapshot starts the grace period for a turn, unless operator input already requested one, and
   * work that runs again cancels it. The caller holds the mutex.
   */
  const reportBackground = Effect.fn("SessionConversation.reportBackground")(function* (
    work: Option.Option<ReadonlyArray<BackgroundWork>>,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const previous = yield* Ref.getAndUpdate(state, (current) => ({
      ...current,
      background: work,
    }));
    const changed = !Equal.equals(previous.background, work);
    yield* Effect.logInfo("Session reported its background work", {
      ...(yield* backgroundFields),
      reported: Option.isSome(work),
      changed,
    });
    if (changed) yield* channel.emit(BackgroundWorkUpdated.make({ session, work }));
    const waiting = Option.filter(previous.answer, Answer.$is("Waiting"));
    if (Option.isNone(waiting)) return;
    const { timers } = waiting.value;
    if (Option.exists(work, Arr.isReadonlyArrayEmpty)) {
      if (previous.turnRequested)
        yield* Effect.flatMap(backgroundFields, (fields) =>
          Effect.logInfo(
            "Session's background work ended; it waits for the turn that operator input requested",
            fields,
          ),
        );
      else if (Option.isNone(timers.grace)) yield* startGrace;
      return;
    }
    if (Option.isNone(timers.grace)) return;
    yield* Fiber.interrupt(timers.grace.value);
    yield* setTimer("grace", Option.none());
    yield* Effect.flatMap(backgroundFields, (fields) =>
      Effect.logInfo("Session's background work runs again; it keeps waiting for the work", fields),
    );
  });

  return {
    awaitBackgroundWork,
    cancelWait,
    reportBackground,
    requestTurn,
    skipTurn,
    returnAnswer: endWait("operator"),
  };
};
