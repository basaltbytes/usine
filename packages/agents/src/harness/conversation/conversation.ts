import {
  type AgentSession,
  type BackgroundWork,
  type OperatorMessageId,
  OperatorMessageRead,
  SessionIdle,
  SessionResumed,
} from "@usine/core/agent/session";
import {
  InterventionState,
  type OperatorAction,
  type OperatorMessage,
  type Steer,
} from "@usine/core/attempt/channel";
import {
  Array as Arr,
  Context,
  Deferred,
  Effect,
  Fiber,
  Option,
  Predicate,
  Ref,
  Semaphore,
} from "effect";
import {
  type AgentSessionError,
  type InterruptedTool,
  type OnDelivery,
  SessionOperationError,
} from "../../runtime.ts";
import { restoredOperatorTurn } from "../adapter.ts";
import type { ContinuationPolicy } from "../continuation.ts";
import {
  advanceTurn,
  type Inbox,
  match,
  type MessageDelivery,
  Receipt,
  type ReadPoint,
  resetProcess,
  type Unread,
} from "../receipts.ts";
import type { SessionChannel } from "../session.ts";
import { Answer, backgroundWait, turnRequested, waitEnded } from "./background.ts";
import type { WaitState, WaitTimer } from "./background.ts";
import { operatorTurn, type UserTurnText } from "../user-turn.ts";

/**
 * How the harness accepted an operator message or own input: `read` if it starts the next turn of
 * an idle session or joins the running turn immediately, `queued` if the harness reads it at its
 * next boundary in the running turn, `next-turn` if no turn runs and the harness reads it when the
 * next turn starts (before that turn's tool calls), and `after-turn` if a turn is ending and the
 * harness holds the input until `turnEnded` before sending it to the next turn.
 */
export type MessageTaken = "read" | "queued" | "next-turn" | "after-turn";

/** How this process delivered an operator message that the harness took, or `unsent` if none. */
const deliveryOf = (taken: MessageTaken | "unsent"): MessageDelivery =>
  taken === "after-turn" || taken === "unsent" ? taken : "sent";

/** The native records of input that a restored session counted; see `Inbox`. */
export interface RestoredItems {
  readonly counted: ReadonlyArray<string>;
  readonly turn: Option.Option<string>;
  readonly saved: ReadonlyArray<string>;
}

interface ConversationOptions<S> {
  readonly session: AgentSession;
  readonly channel: SessionChannel;
  /** The supervision, idle report, and unread messages restored, and the journal to save to. */
  readonly policy: ContinuationPolicy;
  /** Restored messages already submitted to a retained native process. */
  readonly submitted?: ReadonlyArray<OperatorMessageId>;
  /** Whether the session adopted a harness process that outlived a server restart. */
  readonly retained?: boolean;
  /** The native records of input that the restored session counted. */
  readonly items?: RestoredItems;
  /** Decodes what a harness signal says about the operator messages that the session read. */
  readonly decode: (signal: S) => ReadonlyArray<Receipt>;
  /**
   * Queues a message during a turn, or starts another turn in an idle session. Unless it returns
   * `read`, the harness reports the read later in a signal for `observe`.
   */
  readonly send: (
    message: UserTurnText,
    activity: "running" | "idle",
    id: OperatorMessageId,
  ) => Effect.Effect<MessageTaken, AgentSessionError>;
  /** Requests a pause at the harness's next boundary. */
  readonly pause: Effect.Effect<void, AgentSessionError>;
  /** Releases harness resources; runs only when the session is about to return. */
  readonly beforeFinish: Effect.Effect<void, AgentSessionError>;
  /**
   * The minutes that a session that answered waits for its background work to end or start a
   * turn, or `None` for no limit.
   */
  readonly maxBackgroundWaitMinutes: Option.Option<number>;
}

/** The recovery of a session from a lost harness process, from `processLost` until `recover` succeeds. */
interface Recovery {
  /** Whether an operator message or steer was queued during the recovery. */
  readonly guided: boolean;
}

/** An operator message that the harness hasn't read, and what to run when it is read or not. */
interface QueuedMessage extends Unread {
  readonly message: UserTurnText;
  readonly onDelivery: OnDelivery;
}

/** The supervision of one conversation and the operator input that its session read. */
interface ConversationState extends WaitState {
  /** Whether the session's last report was `SessionIdle`, which a `SessionResumed` ends. */
  readonly idleReported: boolean;
  /**
   * The session's tool-call count when it last read an operator message or steer, or `None` after
   * its own input, such as a continuation turn.
   */
  readonly operatorInput: Option.Option<number>;
  readonly closing: boolean;
  /** Completes when operator input ends the current pause. */
  readonly resume: Deferred.Deferred<void>;
  readonly inbox: Inbox<QueuedMessage>;
  /** The session's recovery from a lost harness process, or `None` outside a recovery. */
  readonly recovery: Option.Option<Recovery>;
}

/**
 * Keeps an idle child addressable while on Hold, and keeps an interrupted session waiting until
 * guidance arrives. The adapter's `decode` turns each harness signal that it `observe`s into
 * receipts, and `match` decides which queued operator messages they acknowledge. The conversation
 * reports each message that the session reads, at once or later, with `OperatorMessageRead`, and
 * a queued one also through its `onDelivery`; one still queued when the scope closes is reported
 * unread. The result's `answeredOperator` is true when the session read an operator message or
 * steer after its last tool call.
 *
 * The adapter reports each snapshot of the session's background work with `reportBackground`, and
 * the conversation records each change with `BackgroundWorkUpdated`. An answer while the snapshot
 * lists work waits for that work, up to `maxBackgroundWaitMinutes`: a turn that the work starts
 * replaces the answer, and an answer whose work ended returns once `BACKGROUND_TURN_GRACE` passes
 * without a turn. Operator input that the harness accepts during the wait requests a turn, so only
 * `maxBackgroundWaitMinutes` then returns the earlier answer. The adapter calls `turnStarted`,
 * `turnReported`, `turnSkipped`, `turnEnded`, `processLost`, and `processRestarted` from one fiber
 * or several: each takes the conversation's lock.
 *
 * From `processLost` until `recover` succeeds, an operator message or steer is queued unsent
 * without a send, and `recover` sends it to the new process. A recovery that fails never sends it.
 */
const makeConversation = Effect.fn("SessionConversation.make")(function* <S>(
  options: ConversationOptions<S>,
) {
  const { session, channel, policy } = options;
  const { restored, journal } = policy;
  const mutex = yield* Semaphore.make(1);
  const scope = yield* Effect.scope;
  const restoredAt = yield* channel.toolCalls;
  const restoredAfter = yield* channel.toolResults;
  const submitted = options.submitted ?? [];
  const resume = yield* Deferred.make<void>();
  const state = yield* Ref.make<ConversationState>({
    held: restored.held,
    paused: restored.paused,
    answer: Option.none(),
    dropped: Option.none(),
    idleReported: false,
    operatorInput: Option.none(),
    closing: false,
    background: Option.none(),
    resume,
    recovery: Option.none(),
    inbox: {
      unread: restored.unread.map((message) => ({
        id: message.id,
        message: restoredOperatorTurn(message),
        onDelivery: (delivered) => journal.delivered(message.id, delivered),
        queuedAfter: restoredAfter,
        delivery: submitted.includes(message.id) ? ("sent" as const) : ("unsent" as const),
        turnStart: Option.none(),
      })),
      own: [],
      nextOwn: [],
      counted: options.items?.counted ?? [],
      turn: options.items?.turn ?? Option.none(),
      saved: options.items?.saved ?? [],
    },
  });
  const updateInbox = (f: (inbox: Inbox<QueuedMessage>) => Inbox<QueuedMessage>) =>
    Ref.update(state, (current) => ({ ...current, inbox: f(current.inbox) }));

  /** Records that the session read operator input at tool-call count `count`. */
  const readOperatorInputAt = (count: number) =>
    Ref.update(state, (current) => ({
      ...current,
      operatorInput: Option.some(
        Option.match(current.operatorInput, {
          onNone: () => count,
          onSome: (at) => Math.max(at, count),
        }),
      ),
    }));
  const readOperatorInput = Effect.flatMap(channel.toolCalls, readOperatorInputAt);
  /**
   * Returns the tool-call count where a turn folded in a message queued after `results` finished
   * tool calls: the next tool result, or now if none came since.
   */
  const foldedAt = (results: number) =>
    channel
      .toolCallsAtResult(results)
      .pipe(
        Effect.flatMap(Option.match({ onSome: Effect.succeed, onNone: () => channel.toolCalls })),
      );
  /** Emits that the session read `message` and records where. */
  const markRead = ({ id, queuedAfter }: Unread, at: ReadPoint) =>
    channel
      .emit(OperatorMessageRead.make({ session, messageId: id }))
      .pipe(
        Effect.andThen(
          at === "now"
            ? readOperatorInput
            : at === "turn"
              ? Effect.flatMap(foldedAt(queuedAfter), readOperatorInputAt)
              : at === "restored"
                ? Effect.void
                : readOperatorInputAt(at),
        ),
      );

  /** Reports the messages that a receipt acknowledged as read, with the current session state. */
  const deliver = (
    read: ReadonlyArray<{ readonly message: QueuedMessage; readonly at: ReadPoint }>,
  ) =>
    Effect.gen(function* () {
      if (read.length === 0) return;
      const { held, paused, inbox } = yield* Ref.get(state);
      yield* Effect.logInfo("The session read queued operator messages", {
        sessionId: session.id,
        read: read.length,
        stillQueued: inbox.unread.length,
        at: read.map(({ at }) => at),
      });
      for (const { message, at } of read) yield* markRead(message, at);
      const delivered = InterventionState.make({ held, paused });
      yield* Effect.forEach(read, ({ message }) => message.onDelivery(Option.some(delivered)), {
        discard: true,
      });
    });

  /**
   * Applies `receipt`: saves the native records that it counted, then reports the messages that
   * it acknowledges. The caller holds the mutex.
   */
  const receive = Effect.fn("SessionConversation.receive")(function* (receipt: Receipt) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id, receipt: receipt._tag });
    const calls = yield* channel.toolCalls;
    const matched = match((yield* Ref.get(state)).inbox, receipt, calls);
    if (Option.isSome(matched.repeated))
      yield* Effect.logInfo("Skipping a native input record that the session already counted", {
        sessionId: session.id,
        turnId: matched.repeated.value.turn,
        itemId: matched.repeated.value.id,
      });
    if (Option.isSome(matched.own))
      yield* Effect.logInfo(
        "The harness recorded the session's own input; no operator message read",
        {
          sessionId: session.id,
          ...Option.match(matched.own.value.item, {
            onNone: () => ({}),
            onSome: ({ turn, id }) => ({ turnId: turn, itemId: id }),
          }),
        },
      );
    if (matched.folded > 0)
      yield* Effect.logInfo(
        "A turn started without some sent operator messages; the session reads them where the turn folds them in",
        { sessionId: session.id, later: matched.folded },
      );
    if (matched.turnsQueued > 0)
      yield* Effect.logInfo("Unread operator messages each start a turn after this one", {
        sessionId: session.id,
        turns: matched.turnsQueued,
        toolCalls: calls,
      });
    // Saved before the reads, so a restart never matches these records to another message.
    if (Option.isSome(matched.save)) yield* journal.received(matched.save.value);
    yield* updateInbox(() => matched.inbox);
    yield* deliver(matched.read);
    return {
      read: matched.read.map(({ message }) => message.id),
      repeated: Option.isSome(matched.repeated) ? 1 : 0,
    };
  });

  /**
   * Records how the harness took queued message `id`: a read is reported now, a message for the
   * next turn notes where that turn starts, and an `after-turn` message waits until `turnEnded`
   * before live receipts can match it. The caller holds the mutex.
   */
  const took = (id: OperatorMessageId, taken: MessageTaken) =>
    Effect.gen(function* () {
      const calls = yield* channel.toolCalls;
      yield* updateInbox((inbox) => ({
        ...inbox,
        unread: inbox.unread.map((message) =>
          message.id === id
            ? {
                ...message,
                delivery: deliveryOf(taken),
                turnStart: taken === "next-turn" ? Option.some(calls) : Option.none(),
              }
            : message,
        ),
      }));
      if (taken === "read") {
        yield* receive(Receipt.ById({ ids: [id], at: "now", opensTurn: false }));
        return;
      }
      if (taken === "next-turn")
        yield* Effect.logInfo("The session reads the operator message when its next turn starts", {
          sessionId: session.id,
          toolCalls: calls,
        });
      if (taken === "after-turn")
        yield* Effect.logInfo(
          "The harness holds the operator message until the current turn ends",
          { sessionId: session.id },
        );
    });

  /**
   * Sends the session's own input `message`, such as its task, with `send`, which starts a turn,
   * joins the running one, or holds the input (`after-turn`) for the turn after the running one.
   * The harness's record of it in that turn then reads no operator message with the same text, and
   * an `after-turn` input stays separate until `turnEnded` so a delayed receipt of the ending turn
   * never consumes it. If `send` fails, `message` stays an own input until a turn ends or a
   * process restart clears the own inputs, unless `failed` is `forget`. The caller holds the mutex.
   */
  const sendOwn = <A extends MessageTaken | void, E>(
    message: UserTurnText,
    send: (message: UserTurnText) => Effect.Effect<A, E>,
    failed: "keep" | "forget" = "keep",
  ) =>
    send(message).pipe(
      Effect.tap((taken) =>
        updateInbox((inbox) =>
          taken === "after-turn"
            ? { ...inbox, nextOwn: [...inbox.nextOwn, message] }
            : { ...inbox, own: [...inbox.own, message] },
        ),
      ),
      Effect.onError(() =>
        failed === "keep"
          ? updateInbox((inbox) => ({ ...inbox, own: [...inbox.own, message] }))
          : Effect.logInfo(
              "The session's steer failed; it leaves no own input for the harness's record",
              { sessionId: session.id },
            ),
      ),
    );

  const turnEnded = Effect.fn("SessionConversation.turnEnded")(function* () {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const { dropped, kept, promoted } = yield* Ref.modify(state, (current) => {
      const next = advanceTurn(current.inbox);
      return [next, { ...current, inbox: next.inbox }];
    });
    if (dropped > 0)
      yield* Effect.logInfo(
        "The turn ended without the harness's record of the session's own input; dropping it",
        { sessionId: session.id, dropped },
      );
    if (kept > 0)
      yield* Effect.logInfo(
        "The harness held the session's own input for its next turn; activating it after the turn end",
        { sessionId: session.id, kept },
      );
    if (promoted > 0)
      yield* Effect.logInfo(
        "The harness held operator messages for its next turn; activating them after the turn end",
        { sessionId: session.id, promoted },
      );
  });

  function endTurn(): Effect.Effect<void>;
  function endTurn<A, E>(after: Effect.Effect<A, E>): Effect.Effect<A, E>;
  function endTurn<A, E>(after?: Effect.Effect<A, E>): Effect.Effect<A | void, E> {
    return mutex.withPermits(1)(turnEnded().pipe(Effect.andThen(after ?? Effect.void)));
  }

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const unread = yield* Ref.modify(state, (current) => [
        current.inbox.unread,
        { ...current, inbox: { ...current.inbox, unread: [] } },
      ]);
      if (unread.length === 0) return;
      yield* Effect.logWarning("The session stopped before it read queued operator messages", {
        sessionId: session.id,
        unread: unread.length,
      });
      yield* Effect.forEach(unread, ({ onDelivery }) => onDelivery(Option.none()), {
        discard: true,
      });
    }),
  );

  /**
   * Applies `f` to the conversation state and returns the state before it. Every change of the
   * answer goes through here, except a change of a waiting answer's timers: a `Waiting` answer that
   * `f` replaces or drops stops its timers, except `running`, the timer that ends that wait and
   * calls this. A `Waiting` answer with the same timers continues the same wait. The caller holds
   * the mutex.
   */
  const transition = (f: (current: ConversationState) => ConversationState, running?: WaitTimer) =>
    Effect.gen(function* () {
      const [previous, next] = yield* Ref.modify(state, (current) => {
        const updated = f(current);
        return [[current, updated] as const, updated];
      });
      const replaced = Option.filter(
        Option.filter(previous.answer, Answer.$is("Waiting")),
        (waiting) =>
          !Option.exists(
            next.answer,
            (answer) => Answer.$is("Waiting")(answer) && answer.timers === waiting.timers,
          ),
      );
      if (Option.isNone(replaced)) return previous;
      const { timers } = replaced.value;
      yield* Fiber.interruptAll(
        Arr.getSomes(
          (["limit", "grace"] as const)
            .filter((timer) => timer !== running)
            .map((timer) => timers[timer]),
        ),
      );
      // A dropped wait, or one that its own timer ends, logs why where it ends.
      if (running === undefined && (Option.isSome(next.answer) || next.closing))
        yield* Effect.logInfo(
          next.closing
            ? "A later final answer cancels the previous wait for background work"
            : "A later answer replaces the answer that waits for background work; stopping its wait",
          {
            sessionId: session.id,
            replacedBy: Option.match(next.answer, {
              onNone: () => "Final",
              onSome: ({ _tag }) => _tag,
            }),
            limit: Option.isSome(timers.limit),
            grace: Option.isSome(timers.grace),
          },
        );
      return previous;
    });

  /**
   * Applies `f` to the state for input that the harness accepted, which requests a turn: the turn
   * replaces an answer that a reported turn dropped. An answer that waits or is kept stays until
   * the turn starts, and neither the end of its grace period nor a Release returns it. Returns the
   * state before. The caller holds the mutex.
   */
  const requestTurn = (f: (current: ConversationState) => ConversationState) =>
    Effect.gen(function* () {
      const previous = yield* transition((current) => {
        const next = f(current);
        return {
          ...next,
          answer: Option.map(next.answer, (answer) =>
            Answer.$is("Idle")(answer) ? answer : { ...answer, turnRequested: true },
          ),
          dropped: Option.none(),
        };
      });
      const kept = Option.filter(previous.answer, Answer.$is("Kept"));
      const stays = Option.isSome((yield* Ref.get(state)).answer);
      if (Option.isSome(kept))
        yield* Effect.logInfo(
          `The operator's input starts a turn; ${stays ? "holding back" : "dropping"} ${waitEnded(kept.value.limitPassed).kept}`,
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
   * Returns `message`, or keeps it as the idle report under operator supervision.
   * `limitPassed` marks an answer whose wait limit passed.
   */
  const finish = Effect.fn("SessionConversation.finish")(function* (
    message: string,
    limitPassed = false,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    if (yield* channel.isTerminal) return;
    // The answer replies to the operator if no tool call started after the last operator input.
    const calls = yield* channel.toolCalls;
    const { held, paused, operatorInput } = yield* Ref.get(state);
    const answeredOperator = Option.exists(operatorInput, (at) => at === calls);
    if (held || paused) {
      yield* transition((current) => ({
        ...current,
        answer: Option.some(Answer.Idle({ message, limitPassed })),
        idleReported: true,
      }));
      yield* channel.emit(
        SessionIdle.make({ session, message: Option.some(message), answeredOperator }),
      );
      yield* Effect.logInfo("Session is idle under operator supervision", {
        sessionId: session.id,
        held,
        paused,
        answeredOperator,
      });
      return;
    }
    yield* transition((current) => ({ ...current, answer: Option.none(), closing: true }));
    yield* options.beforeFinish.pipe(Effect.tapError(channel.fail));
    yield* channel.finish(session, message, answeredOperator, limitPassed);
  });

  const wait = backgroundWait({
    session,
    channel,
    state,
    mutex,
    scope,
    transition,
    finish,
    maxBackgroundWaitMinutes: options.maxBackgroundWaitMinutes,
  });

  /** Ends a takeover: returns the idle report, or the kept answer, unless the session is paused. */
  const release = Effect.gen(function* () {
    const current = yield* Ref.updateAndGet(state, (latest) => ({ ...latest, held: false }));
    if (current.paused || Option.isNone(current.answer)) return "read" as const;
    // The answer of the requested turn replaces this one.
    if (turnRequested(current.answer.value)) return "read" as const;
    yield* Answer.$match(current.answer.value, {
      Waiting: () => Effect.void,
      Idle: ({ message, limitPassed }) => finish(message, limitPassed),
      Kept: ({ message, limitPassed }) =>
        transition((latest) => ({ ...latest, answer: Option.none() })).pipe(
          Effect.andThen(
            Effect.logInfo(
              `The operator released the session; returning ${waitEnded(limitPassed).kept}`,
              { sessionId: session.id },
            ),
          ),
          Effect.andThen(finish(message, limitPassed)),
        ),
    });
    return "read" as const;
  });

  /**
   * Pauses the session at the harness's next boundary. During a recovery, the pause sends no
   * request: the recovery reads it before it sends any input to the new process.
   */
  const interrupt = Effect.gen(function* () {
    const { pausing, recovering } = yield* Ref.modify(state, (current) => [
      { pausing: !current.paused, recovering: Option.isSome(current.recovery) },
      { ...current, paused: true },
    ]);
    if (pausing && recovering)
      yield* Effect.logInfo(
        "The session recovers from a lost harness process; the recovery applies the pause",
        { sessionId: session.id },
      );
    else if (pausing)
      yield* options.pause.pipe(
        Effect.onError(() => Ref.update(state, (current) => ({ ...current, paused: false }))),
      );
    return "read" as const;
  });

  /**
   * Sends an operator message or steer. A stopped session first sends the restored messages that
   * this process hasn't sent, then starts its turn with `action`. The session resumes if it was
   * stopped or last reported idle, even if a later answer, such as one that waits for background
   * work, replaced its idle report. During a recovery, `action` is queued unsent with no send, and
   * returns `unsent`: `recover` sends it to the new process.
   */
  const message = Effect.fn("SessionConversation.message")(function* (
    action: Steer | OperatorMessage,
    onDelivery: OnDelivery,
  ) {
    const before = yield* Ref.get(state);
    const text = operatorTurn(action);
    const stopped = Option.exists(before.answer, Answer.$is("Idle")) || before.paused;
    // No turn runs after an answer, even one that waits for background work, until operator input
    // during that wait asks for a turn.
    const answered = Option.exists(before.answer, Predicate.not(turnRequested));
    const sendNow = Effect.gen(function* () {
      const replayed = stopped
        ? before.inbox.unread.filter(({ delivery }) => delivery === "unsent")
        : [];
      for (const [index, unsent] of replayed.entries()) {
        const activity = index === 0 && answered ? "idle" : "running";
        const replayTaken = yield* options.send(unsent.message, activity, unsent.id);
        yield* took(unsent.id, replayTaken);
      }
      const activity = replayed.length === 0 && answered ? "idle" : "running";
      yield* Effect.logInfo(
        activity === "idle"
          ? "The operator's input starts a turn"
          : "The operator's input joins the turn that runs or starts",
        { sessionId: session.id, action: action._tag, activity, replayed: replayed.length },
      );
      return yield* options.send(text, activity, action.id);
    });
    // Completion takes the same lock, so an accepted message sets the Hold before a running turn
    // can return; a rejected message changes no state.
    const taken: MessageTaken | "unsent" = Option.isSome(before.recovery)
      ? yield* Effect.as(
          Effect.logInfo(
            "The session recovers from a lost harness process; the recovery sends the operator's input to the new process",
            { sessionId: session.id, action: action._tag },
          ),
          "unsent" as const,
        )
      : yield* sendNow;
    if (taken === "read") yield* readOperatorInput;
    const next = yield* Deferred.make<void>();
    const previous = yield* requestTurn((current) => ({
      ...current,
      held: action._tag === "OperatorMessage" || current.held,
      paused: false,
      // The turn replaces an idle report and a kept answer.
      answer: Option.filter(current.answer, Answer.$is("Waiting")),
      idleReported: false,
      resume: next,
      recovery: Option.map(current.recovery, () => ({ guided: true })),
    }));
    yield* Deferred.succeed(previous.resume, undefined);
    if (taken !== "read") {
      const queuedAfter = yield* channel.toolResults;
      yield* updateInbox((inbox) => ({
        ...inbox,
        unread: [
          ...inbox.unread,
          {
            id: action.id,
            message: text,
            onDelivery,
            queuedAfter,
            delivery: deliveryOf(taken),
            turnStart: Option.none(),
          },
        ],
      }));
      if (taken !== "unsent") yield* took(action.id, taken);
    }
    if (stopped || previous.idleReported) yield* channel.emit(SessionResumed.make({ session }));
    if (taken === "read")
      yield* channel.emit(OperatorMessageRead.make({ session, messageId: action.id }));
    return taken;
  });

  const intervene = Effect.fn("SessionConversation.intervene")(function* (
    action: OperatorAction,
    onDelivery: OnDelivery,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id, action: action._tag });
    if (yield* channel.isTerminal) {
      return yield* SessionOperationError.make({
        operation: "steer",
        sessionId: Option.some(session.id),
        message: "This session has already returned",
        cause: new Error("session closed"),
      });
    }
    const taken: MessageTaken | "unsent" =
      action._tag === "ReturnAnswer"
        ? yield* Effect.as(wait.returnAnswer, "read" as const)
        : action._tag === "Release"
          ? yield* release
          : action._tag === "Interrupt"
            ? yield* interrupt
            : yield* message(action, onDelivery);
    const { held, paused } = yield* Ref.get(state);
    yield* Effect.logInfo("Session intervention applied", {
      sessionId: session.id,
      action: action._tag,
      held,
      paused,
      queued: taken !== "read",
    });
    return InterventionState.make({ held, paused, queued: taken !== "read" });
  }, mutex.withPermits(1));

  if (Option.isSome(restored.idle) && restored.idleAnsweredOperator) {
    yield* Ref.update(state, (current) => ({ ...current, operatorInput: Option.some(restoredAt) }));
    yield* Effect.logInfo("The restored idle report replies to the operator", {
      sessionId: session.id,
    });
  }
  if (Option.isSome(restored.idle)) yield* finish(restored.idle.value);
  else if (restored.paused) yield* finish("Session paused before restart");

  /** Returns `message`, or waits for the background work that the latest snapshot lists. */
  const answer = (message: string) =>
    Effect.flatMap(Ref.get(state), ({ background }) =>
      Option.exists(background, Arr.isReadonlyArrayNonEmpty)
        ? wait.awaitBackgroundWork(message)
        : finish(message),
    );

  /**
   * Ends the turn with `end` unless `unread` counts input, which starts another turn. Returns
   * whether it ended the turn.
   */
  const endUnlessUnread = <E>(unread: Effect.Effect<number>, end: Effect.Effect<void, E>) =>
    Effect.gen(function* () {
      const count = yield* unread;
      if (count === 0) return yield* Effect.as(end, true);
      yield* Effect.logInfo(
        "Session's turn ended with input that starts another turn; waiting for that turn",
        { sessionId: session.id, unread: count },
      );
      return false;
    });

  return {
    /**
     * Returns `message`, the answer of the session's last turn, or keeps it as the idle report
     * under operator supervision. While the latest snapshot lists background work, the session
     * first waits for that work, up to the configured limit: until the work starts a turn, or until
     * a snapshot lists none and no turn starts within `BACKGROUND_TURN_GRACE`.
     */
    finish: (message: string) => mutex.withPermits(1)(answer(message)),
    /**
     * Returns `message` as `finish` does, unless `unread` counts input that the harness hasn't
     * read or that started a turn since `message`. `unread` runs under the conversation's lock, so
     * it counts an operator message that was being sent. That input starts another turn, whose
     * answer the session returns instead. Returns whether the conversation took `message`.
     */
    finishUnlessUnread: (message: string, unread: Effect.Effect<number>) =>
      mutex.withPermits(1)(endUnlessUnread(unread, answer(message))),
    /**
     * Fails the session with `error` because its turn ended without an answer, unless the session
     * has an unread operator message or `unread` counts input that starts another turn. `unread`
     * runs under the conversation's lock, as in `finishUnlessUnread`.
     */
    failUnlessUnread: (error: AgentSessionError, unread: Effect.Effect<number>) =>
      mutex.withPermits(1)(
        endUnlessUnread(
          Effect.zipWith(unread, Ref.get(state), (count, { inbox }) =>
            Math.max(count, inbox.unread.length),
          ),
          Effect.logWarning("Session's turn ended without a result; failing the session", {
            sessionId: session.id,
          }).pipe(Effect.andThen(channel.fail(error))),
        ),
      ),
    /** Reports operator message `id` unread, because the harness cancelled it before a turn read it. */
    messageCancelled: (id: OperatorMessageId) =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const { inbox } = yield* Ref.get(state);
          const cancelled = inbox.unread.filter((message) => message.id === id);
          const unread = inbox.unread.filter((message) => message.id !== id);
          yield* updateInbox((latest) => ({ ...latest, unread }));
          yield* Effect.logInfo("The harness cancelled a queued message before a turn read it", {
            sessionId: session.id,
            messageId: id,
            operatorMessage: cancelled.length > 0,
          });
          yield* Effect.forEach(cancelled, ({ onDelivery }) => onDelivery(Option.none()), {
            discard: true,
          });
        }),
      ),
    withdrawUnlessUnread: wait.withdrawUnlessUnread,
    /**
     * Records a snapshot of the session's background work that replaces the previous one: every
     * piece of work that runs, or `None` if the harness doesn't report it.
     */
    reportBackground: (work: Option.Option<ReadonlyArray<BackgroundWork>>) =>
      wait.reportBackground(work).pipe(mutex.withPermits(1)),
    /**
     * Records that the session started a turn: ends the wait for its background work and drops the
     * answer that an ended wait kept for a Release.
     */
    turnStarted: mutex.withPermits(1)(wait.cancelWait("turn started")),
    /**
     * Records that the harness reported a turn that no message confirms yet: does what
     * `turnStarted` does, but `turnSkipped` can restore the answer until `turnStarted`, operator
     * input, or `processLost`.
     */
    turnReported: mutex.withPermits(1)(wait.cancelWait("turn reported")),
    /**
     * Records that the reported turn ended without a model turn, and restores the answer that
     * `turnReported` dropped. Does nothing if there is no such answer.
     */
    turnSkipped: mutex.withPermits(1)(wait.restoreAnswer),
    /**
     * Records that the session's turn ended: drops the session's own inputs that the harness didn't
     * record, activates any inputs held with `after-turn` for the next turn, and optionally runs
     * `after` under the same lock so the adapter updates its turn state atomically.
     */
    turnEnded: endTurn,
    /**
     * Records that the harness process was lost: ends the wait for its background work, keeps the
     * answer that an ended wait kept for the recovery, and queues operator input for `recover`
     * until a recovery succeeds. A loss during a recovery keeps that recovery's queued input.
     */
    processLost: mutex.withPermits(1)(
      Ref.update(state, (current) => ({
        ...current,
        recovery: Option.orElseSome(current.recovery, () => ({ guided: false })),
      })).pipe(Effect.andThen(wait.cancelWait("process restarted"))),
    ),
    /**
     * Records that a new harness process replaced the lost one: clears the earlier process's own
     * inputs, marks queued operator messages unsent for the new process, and records the
     * background work as not reported until the new process reports it.
     */
    processRestarted: mutex.withPermits(1)(
      Effect.gen(function* () {
        const { droppedOwn, droppedNextOwn, reset } = yield* Ref.modify(state, (current) => {
          const next = resetProcess(current.inbox);
          return [next, { ...current, inbox: next.inbox }];
        });
        if (droppedOwn > 0 || droppedNextOwn > 0 || reset > 0)
          yield* Effect.logInfo("Reset process-bound conversation inbox after restart", {
            sessionId: session.id,
            droppedOwn,
            droppedNextOwn,
            reset,
          });
        const { background } = yield* Ref.get(state);
        if (Option.isSome(background)) yield* wait.reportBackground(Option.none());
      }),
    ),
    intervene,
    /**
     * Sends the session's own input `message`, such as its task, with `send`, which starts a turn,
     * joins the running one, or holds the input (`after-turn`) for the turn after the running one.
     * The harness's record of it in that turn then reads no operator message with the same text.
     * Holds the conversation's lock while it sends: a receipt that is saving when the send starts
     * can't write back an inbox without `message`, and a turn end that arrives during the send
     * activates `message` if `send` returned `after-turn`.
     */
    sendOwn: <A extends MessageTaken | void, E>(
      message: UserTurnText,
      send: (message: UserTurnText) => Effect.Effect<A, E>,
    ) => mutex.withPermits(1)(sendOwn(message, send)),
    /**
     * Sends a steer without an operator message ID as the session's own input, as `sendOwn` does.
     * An accepted steer requests a turn, as an operator message does, so the end of a grace period
     * no longer returns the waiting answer. If `send` fails, the steer leaves no own input, so a
     * later operator message with the same text is read at its record.
     */
    steer: <A extends MessageTaken | void, E>(
      message: UserTurnText,
      send: (message: UserTurnText) => Effect.Effect<A, E>,
    ) =>
      mutex.withPermits(1)(
        sendOwn(message, send, "forget").pipe(Effect.tap(() => requestTurn((current) => current))),
      ),
    recover: Effect.fn("SessionConversation.recover")(function* (
      tools: ReadonlyArray<InterruptedTool>,
      send: (
        message: UserTurnText,
        id?: OperatorMessageId,
      ) => Effect.Effect<MessageTaken, AgentSessionError>,
      empty: boolean = false,
    ) {
      yield* Effect.annotateCurrentSpan({ sessionId: session.id });
      if (yield* channel.isTerminal)
        return yield* Effect.logInfo("Skipping continuation of a terminal child", {
          sessionId: session.id,
        });
      const before = yield* Ref.get(state);
      const kept = Option.filter(before.answer, Answer.$is("Kept"));
      // Operator input queued during the recovery starts the next turn unless the session pauses.
      const guided =
        Option.exists(before.recovery, (recovery) => recovery.guided) && !before.paused;
      // A child without its task gets it under supervision, so it doesn't stop first. The idle
      // report that `finish` keeps replaces the kept answer.
      if (
        (before.held || before.paused) &&
        !Option.exists(before.answer, Answer.$is("Idle")) &&
        !empty &&
        !guided
      ) {
        if (Option.isSome(kept)) {
          const { message, limitPassed } = kept.value;
          yield* Effect.logInfo(`The recovered session reports ${waitEnded(limitPassed).kept}`, {
            sessionId: session.id,
            held: before.held,
            paused: before.paused,
          });
          yield* finish(message, limitPassed);
        } else yield* finish("Session interrupted before its turn returned");
      }
      const snapshot = yield* Ref.get(state);
      /**
       * Records the harness's own input: it resumes a session that last reported idle and doesn't
       * reply to the operator.
       */
      const ownInput = Effect.gen(function* () {
        const current = yield* transition((latest) => ({
          ...latest,
          answer: Option.filter(latest.answer, Predicate.not(Answer.$is("Idle"))),
          idleReported: false,
          operatorInput: Option.none(),
        }));
        if (current.idleReported) yield* channel.emit(SessionResumed.make({ session }));
        if (Option.isSome(current.operatorInput))
          yield* Effect.logInfo(
            "The harness sent its own continuation input; the next answer no longer replies to the operator",
            { sessionId: session.id },
          );
      });
      yield* policy.recover(
        {
          cause: Option.isSome(before.recovery) ? "process-lost" : "server-restart",
          retained: options.retained === true,
          held: snapshot.held,
          paused: snapshot.paused,
          idle: Option.exists(snapshot.answer, Answer.$is("Idle")),
          empty,
        },
        tools,
        snapshot.inbox.unread
          .filter(({ delivery }) => delivery === "unsent")
          .map(({ id, message }) => ({ id, message })),
        channel.emit,
        (message, id) =>
          id === undefined
            ? sendOwn(message, send).pipe(Effect.andThen(ownInput))
            : send(message, id).pipe(Effect.flatMap((taken) => took(id, taken))),
      );
      // A held child gets no continuation, so the queued operator input starts its turn.
      const unsent = guided
        ? (yield* Ref.get(state)).inbox.unread.filter(({ delivery }) => delivery === "unsent")
        : [];
      if (unsent.length > 0)
        yield* Effect.logInfo(
          "The recovered session sends the operator input that was queued during the recovery",
          { sessionId: session.id, unsent: unsent.length },
        );
      for (const { id, message } of unsent) {
        const taken = yield* send(message, id);
        yield* took(id, taken);
      }
      const ended = yield* Ref.modify(state, (latest) => [
        Option.isSome(latest.recovery),
        { ...latest, recovery: Option.none() },
      ]);
      if (ended)
        yield* Effect.logInfo(
          "The recovery from a lost harness process ended; operator input reaches the new process",
          { sessionId: session.id },
        );
    }, mutex.withPermits(1)),
    /**
     * Applies what the harness signal `signal` says about the operator messages that the session
     * read. Returns the IDs of the messages that it acknowledged, oldest first, and how many native
     * records it repeated.
     */
    observe: (signal: S) =>
      mutex.withPermits(1)(
        Effect.forEach(options.decode(signal), receive).pipe(
          Effect.map((results) => ({
            read: results.flatMap(({ read }) => read),
            repeated: results.reduce((sum, { repeated }) => sum + repeated, 0),
          })),
        ),
      ),
    /** Waits until the session is not paused; harness hooks run it before each tool call or model request. */
    awaitUnpaused: Effect.flatMap(Ref.get(state), (current) =>
      current.paused ? Deferred.await(current.resume) : Effect.void,
    ),
    isPaused: Effect.map(Ref.get(state), ({ paused }) => paused),
    /** Whether the session finished a turn and waits under operator supervision. */
    isIdle: Effect.map(Ref.get(state), ({ answer }) => Option.exists(answer, Answer.$is("Idle"))),
    isClosing: Effect.map(Ref.get(state), ({ closing }) => closing),
    /** The queued operator messages that the harness hasn't read, oldest first. */
    unread: Effect.map(Ref.get(state), ({ inbox }) =>
      inbox.unread.map(({ id, message }) => ({ id, message })),
    ),
  };
});

/** The conversation factory shared by the adapters. A replay can control send and answer timing per session. */
export const ConversationFactory = Context.Reference<typeof makeConversation>(
  "@usine/agents/ConversationFactory",
  { defaultValue: () => makeConversation },
);

export const sessionConversation: typeof makeConversation = (options) =>
  ConversationFactory.use((make) => make(options));
