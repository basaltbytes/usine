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
 * operator supervised the session, kept without an idle report. `Idle` is the idle report under
 * operator supervision. A Release returns a kept answer or an idle report. `turnRequested` is true
 * while operator input asks the harness to start a turn, whose answer replaces this one: only
 * `limit` then ends a wait, and a Release doesn't return a kept answer. `limitPassed` marks an
 * answer whose wait for background work ended at its limit, rather than when the work ended.
 */
export type Answer = Data.TaggedEnum<{
  Waiting: {
    readonly message: string;
    readonly timers: WaitTimers;
    readonly turnRequested: boolean;
    /** When the wait started, which its limit counts from. */
    readonly since: DateTime.Utc;
  };
  Kept: {
    readonly message: string;
    readonly limitPassed: boolean;
    readonly turnRequested: boolean;
  };
  Idle: { readonly message: string; readonly limitPassed: boolean };
}>;
export const Answer = Data.taggedEnum<Answer>();

/** Returns whether operator input asks for a turn that replaces `answer`. */
export const turnRequested = (answer: Answer): boolean =>
  !Answer.$is("Idle")(answer) && answer.turnRequested;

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

/** The part of a conversation's state that its wait for background work reads and changes. */
export interface WaitState {
  readonly held: boolean;
  readonly paused: boolean;
  /** The answer that the session hasn't returned; a later answer replaces it. */
  readonly answer: Option.Option<Answer>;
  /**
   * The answer that a reported turn dropped, until a message of the turn confirms it. A reported
   * turn that ends without a model turn restores it.
   */
  readonly dropped: Option.Option<Answer>;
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
    const { answer, held, paused, background } = yield* Ref.get(state);
    const waiting = Option.filter(answer, Answer.$is("Waiting"));
    if (Option.isNone(waiting) || (endedBy !== "limit" && waiting.value.turnRequested)) {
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
          answer: Option.some(Answer.Kept({ message, limitPassed, turnRequested: false })),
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
          turnRequested: false,
          since,
        }),
      ),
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
   * dropped answer for `restoreAnswer`, unless operator input already requested a turn. The caller
   * holds the mutex.
   */
  const cancelWait = Effect.fn("SessionConversation.cancelWait")(function* (
    reason: "turn started" | "turn reported" | "process restarted",
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const restorable = (answer: Answer) =>
      reason === "turn reported" && !Answer.$is("Idle")(answer) && !answer.turnRequested;
    const { answer, dropped } = yield* transition((current) => ({
      ...current,
      answer: Option.filter(
        current.answer,
        ({ _tag }) => _tag === "Idle" || (_tag === "Kept" && reason === "process restarted"),
      ),
      dropped:
        reason === "turn reported"
          ? Option.orElse(Option.filter(current.answer, restorable), () => current.dropped)
          : Option.none(),
    }));
    const fields = { ...(yield* backgroundFields), reason };
    if (Option.isSome(dropped) && reason !== "turn reported")
      yield* Effect.logInfo(
        "Session can no longer restore the answer that a reported turn dropped",
        {
          ...fields,
          answer: dropped.value._tag,
        },
      );
    if (Option.isNone(answer)) return;
    yield* Answer.$match(answer.value, {
      Waiting: (waiting) =>
        Effect.gen(function* () {
          yield* channel.emit(AnswerWaitEnded.make({ session }));
          yield* Effect.logInfo("Session dropped the answer that waits for its background work", {
            ...fields,
            restorable: restorable(waiting),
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
   * Applies `f` to the state for input that the harness accepted, which requests a turn. An answer
   * that waits or is kept stays until the turn starts, and neither the end of its grace period nor
   * a Release returns it until then. The session can no longer restore an answer that a reported
   * turn dropped. Returns the state before. The caller holds the mutex.
   */
  const requestTurn = (f: (current: S) => S) =>
    Effect.gen(function* () {
      const previous = yield* transition((current) => {
        const next = f(current);
        return {
          ...next,
          answer: Option.map(
            next.answer,
            Answer.$match({
              Waiting: (waiting) => Answer.Waiting({ ...waiting, turnRequested: true }),
              Kept: (kept) => Answer.Kept({ ...kept, turnRequested: true }),
              Idle: (idle) => idle,
            }),
          ),
          dropped: Option.none(),
        };
      });
      const kept = Option.filter(previous.answer, Answer.$is("Kept"));
      if (Option.isSome(kept) && !kept.value.turnRequested)
        yield* Effect.logInfo(
          `The operator's input requests a turn that replaces ${waitEnded(kept.value.limitPassed).kept}`,
          { sessionId: session.id },
        );
      if (Option.isSome(previous.dropped))
        yield* Effect.logInfo(
          "The operator's input starts a turn; the session can no longer restore the answer that a reported turn dropped",
          { sessionId: session.id, answer: previous.dropped.value._tag },
        );
      return previous;
    });

  /**
   * Keeps `answer` for a Release, or returns it if the operator ended the supervision meanwhile. The
   * caller holds the mutex.
   */
  const keep = ({ message, limitPassed }: Data.TaggedEnum.Value<Answer, "Kept">) =>
    Effect.gen(function* () {
      const { held, paused } = yield* Ref.get(state);
      if (!held && !paused) return yield* finish(message, limitPassed);
      const answer = Answer.Kept({ message, limitPassed, turnRequested: false });
      yield* transition((current) => ({ ...current, answer: Option.some(answer) }));
    });

  /**
   * Records that operator input that requested a turn ended without one. Unless `unread` counts
   * other input that starts a turn, the session goes on with the answer from before that input: the
   * grace period ends a wait again, and starts again if it passed meanwhile. A Release returns a
   * kept answer, at once if the operator already released the session. Takes the mutex, and runs `unread` under it.
   */
  const withdrawUnlessUnread = Effect.fn("SessionConversation.withdrawUnlessUnread")(function* (
    unread: Effect.Effect<number>,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    if ((yield* unread) > 0) return;
    const { answer, background } = yield* Ref.get(state);
    const requested = Option.filter(answer, turnRequested);
    const kept = Option.filter(requested, Answer.$is("Kept"));
    if (Option.isSome(kept)) {
      const fields = yield* backgroundFields;
      yield* Effect.logInfo(
        `No operator input requests a turn any more; the session goes on with ${waitEnded(kept.value.limitPassed).kept}`,
        fields,
      );
      return yield* keep(kept.value);
    }
    const waiting = Option.filter(requested, Answer.$is("Waiting"));
    if (Option.isNone(waiting)) return;
    yield* transition((current) => ({
      ...current,
      answer: Option.some(Answer.Waiting({ ...waiting.value, turnRequested: false })),
    }));
    yield* Effect.flatMap(backgroundFields, (fields) =>
      Effect.logInfo(
        "No operator input requests a turn any more; the session's answer waits as before",
        fields,
      ),
    );
    if (
      Option.exists(background, Arr.isReadonlyArrayEmpty) &&
      Option.isNone(waiting.value.timers.grace)
    )
      yield* startGrace;
  }, mutex.withPermits(1));

  /**
   * Restores the answer that a reported turn dropped, after the turn ended without a model turn. A
   * waiting answer waits again, within its first limit. A kept answer returns if the operator ended
   * the supervision meanwhile. Does nothing if no answer was dropped. The caller holds the mutex.
   */
  const restoreAnswer = Effect.gen(function* () {
    const { dropped, background } = yield* Ref.get(state);
    if (Option.isNone(dropped)) return;
    yield* transition((current) => ({ ...current, dropped: Option.none() }));
    yield* Effect.logInfo("The reported turn ran no model turn; restoring the session's answer", {
      ...(yield* backgroundFields),
      answer: dropped.value._tag,
    });
    yield* Answer.$match(dropped.value, {
      Waiting: ({ message, since }) =>
        awaitBackgroundWork(message, since).pipe(
          Effect.andThen(
            Option.exists(background, Arr.isReadonlyArrayEmpty) ? startGrace : Effect.void,
          ),
        ),
      Kept: keep,
      Idle: () => Effect.void,
    });
  }).pipe(Effect.withSpan("SessionConversation.restoreAnswer"));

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
    const { timers, turnRequested } = waiting.value;
    if (Option.exists(work, Arr.isReadonlyArrayEmpty)) {
      if (turnRequested)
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
    restoreAnswer,
    returnAnswer: endWait("operator"),
    withdrawUnlessUnread,
  };
};
