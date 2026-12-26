import type { AgentSession, OperatorMessageId } from "@usine/core/agent/session";
import {
  Data,
  DateTime,
  Duration,
  Effect,
  Fiber,
  Option,
  Ref,
  type Scope,
  type Semaphore,
} from "effect";
import { AgentResultError } from "../../runtime.ts";
import { type Inbox, pendingTurns, type Unread } from "../receipts.ts";
import type { SessionChannel } from "../session.ts";
import type { WaitEnd, WaitState } from "./background.ts";

/**
 * What the harness runs, as far as it reports that. `Idle` holds from its idle report with pending
 * input until a turn, new input, or a started message, and `Reported` once it then reports a turn
 * that no message confirms yet. Otherwise it is `Unknown`, as for a harness that reports no idle
 * state. `since` is when the wait for the turn of pending input started, and `timer` ends that wait
 * at its limit.
 */
export type HarnessTurn = Data.TaggedEnum<{
  Unknown: {};
  Idle: {
    readonly since: Option.Option<DateTime.Utc>;
    readonly timer: Option.Option<Fiber.Fiber<void>>;
  };
  Reported: { readonly since: Option.Option<DateTime.Utc> };
}>;
export const HarnessTurn = Data.taggedEnum<HarnessTurn>();

/** What ends the wait for the turn of accepted input, besides a Release that restarts it. */
type InputWaitEnd = WaitEnd | "new input" | "message started";

/** The part of a conversation's state that its wait for the turn of accepted input reads. */
interface InputWaitState extends Pick<WaitState, "held" | "paused" | "answer" | "requested"> {
  readonly inbox: Inbox<Unread>;
  readonly harness: HarnessTurn;
}

/** The input that the harness has and that can still start a turn. */
interface PendingInput {
  /** The operator messages, oldest first. */
  readonly pending: ReadonlyArray<OperatorMessageId>;
  /** How many turns the harness queues for other input. */
  readonly otherTurns: number;
  /** Whether the harness read operator input whose turn hasn't answered. */
  readonly read: boolean;
}

/** Returns the input that the harness has and that can still start a turn, or `None` without any. */
export const pendingInput = ({
  inbox,
  requested,
}: Pick<InputWaitState, "inbox" | "requested">): Option.Option<PendingInput> => {
  const input = {
    pending: pendingTurns(inbox).map(({ id }) => id),
    otherTurns: inbox.otherTurns,
    read: Option.exists(requested, ({ read }) => read),
  };
  return input.pending.length > 0 || input.otherTurns > 0 || input.read
    ? Option.some(input)
    : Option.none();
};

interface InputWaitOptions<S extends InputWaitState> {
  readonly session: AgentSession;
  readonly channel: SessionChannel;
  readonly state: Ref.Ref<S>;
  /** The conversation's lock, which the timer takes. */
  readonly mutex: Semaphore.Semaphore;
  /** The conversation's scope, where the timer runs. */
  readonly scope: Scope.Scope;
  /** The minutes that an idle harness can take to start the turn, or `None` for no limit. */
  readonly maxWaitMinutes: Option.Option<number>;
}

/**
 * The limit on how long an idle harness can take to start the turn of input that it accepted. The
 * harness can lose that input, for example when the server restarts while it is being sent, and then
 * reports nothing. When the limit passes, the session fails rather than return an answer from before
 * the input. A Hold or a pause suspends the limit. The limit needs the harness's report that it is
 * idle: without one, the turn can run unseen. The caller of each effect holds the mutex.
 */
export const inputWait = <S extends InputWaitState>(options: InputWaitOptions<S>) => {
  const { session, channel, state, mutex, scope } = options;
  const limit = Option.map(options.maxWaitMinutes, Duration.minutes);

  /** Sets what the harness runs, and stops the timer of the previous state because of `reason`. */
  const set = (reason: InputWaitEnd | "released", f: (previous: HarnessTurn) => HarnessTurn) =>
    Effect.gen(function* () {
      const previous = yield* Ref.modify(state, (current) => [
        current.harness,
        { ...current, harness: f(current.harness) },
      ]);
      if (!HarnessTurn.$is("Idle")(previous) || Option.isNone(previous.timer)) return;
      yield* Fiber.interrupt(previous.timer.value);
      yield* Effect.logInfo("Stopping the wait limit for the turn of accepted input", {
        sessionId: session.id,
        reason,
        since: Option.getOrUndefined(Option.map(previous.since, DateTime.formatIso)),
      });
    });

  /** Fails the session once the limit passed, unless its input is over or the operator supervises it. */
  const expire = Effect.fn("SessionConversation.expireInput")(function* (after: Duration.Duration) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const current = yield* Ref.get(state);
    // This timer has run, so nothing interrupts it from here.
    yield* Ref.update(state, (latest) => ({
      ...latest,
      harness: HarnessTurn.Idle({ since: Option.none(), timer: Option.none() }),
    }));
    const { held, paused } = current;
    const input = pendingInput(current);
    const fields = {
      sessionId: session.id,
      limit: Duration.format(after),
      ...Option.getOrUndefined(input),
    };
    if (held || paused || Option.isNone(input)) {
      yield* Effect.logInfo("The wait limit for the turn of accepted input ends nothing", {
        ...fields,
        held,
        paused,
      });
      return;
    }
    if (yield* channel.isTerminal) return;
    yield* Effect.logWarning(
      "The harness started no turn for input that it accepted within the wait limit; failing the session",
      fields,
    );
    yield* channel.fail(
      AgentResultError.make({
        sessionId: Option.some(session.id),
        message: `The agent started no turn for a message within the wait limit of ${Duration.format(after)}. The message can be lost.`,
      }),
    );
  });

  /**
   * Starts the limit, counted from `since` or from now, if the harness is idle with pending input
   * and nothing else ends the wait: a Hold or pause waits for the operator, and an answer that waits
   * for background work has its own limit. No other timer of this wait runs.
   */
  const start = Effect.fn("SessionConversation.startInputWait")(function* (
    since: Option.Option<DateTime.Utc>,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const current = yield* Ref.get(state);
    const input = pendingInput(current);
    if (
      Option.isNone(limit) ||
      !HarnessTurn.$is("Idle")(current.harness) ||
      current.held ||
      current.paused ||
      Option.isSome(current.answer) ||
      Option.isNone(input)
    )
      return;
    const after = limit.value;
    const now = yield* DateTime.now;
    const from = Option.getOrElse(since, () => now);
    const remaining = Duration.subtract(after, DateTime.distance(from, now));
    const timer = yield* Effect.sleep(Duration.max(Duration.zero, remaining)).pipe(
      Effect.andThen(expire(after).pipe(mutex.withPermits(1))),
      Effect.forkIn(scope),
    );
    yield* Ref.update(state, (latest) => ({
      ...latest,
      harness: HarnessTurn.Idle({ since: Option.some(from), timer: Option.some(timer) }),
    }));
    yield* Effect.logInfo("The harness is idle with input that starts a turn; limiting the wait", {
      sessionId: session.id,
      limit: Duration.format(after),
      since: DateTime.formatIso(from),
      ...input.value,
    });
  });

  return {
    /**
     * Records that the harness is idle with pending input, and continues the wait that a reported
     * turn paused. A limit that already runs goes on.
     */
    idle: Effect.gen(function* () {
      const { harness } = yield* Ref.get(state);
      if (HarnessTurn.$is("Idle")(harness) && Option.isSome(harness.timer)) return;
      const since = HarnessTurn.$is("Unknown")(harness) ? Option.none() : harness.since;
      yield* Ref.update(state, (current) => ({
        ...current,
        harness: HarnessTurn.Idle({ since, timer: Option.none() }),
      }));
      yield* start(since);
    }),
    /** Counts the limit from now, after the operator released the session. */
    restart: Effect.gen(function* () {
      yield* set("released", (previous) =>
        HarnessTurn.$is("Idle")(previous)
          ? HarnessTurn.Idle({ since: Option.none(), timer: Option.none() })
          : previous,
      );
      yield* start(Option.none());
    }),
    /**
     * Ends the wait: the harness runs a turn, its process was lost, or it got new input or started a
     * message, after which its last idle report is out of date. A turn that is only reported suspends
     * the wait until the next idle report.
     */
    ended: (reason: InputWaitEnd) =>
      set(reason, (previous) =>
        reason === "turn reported" && !HarnessTurn.$is("Unknown")(previous)
          ? HarnessTurn.Reported({ since: previous.since })
          : HarnessTurn.Unknown(),
      ),
  };
};
