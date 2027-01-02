import {
  type AgentReport,
  AgentResultError,
  AgentSessionError,
  type ChildBackend,
  reportText,
  type RunningSession,
} from "@usine/agents/runtime";
import type { AgentSessionId, ChildSessionCount } from "@usine/core/agent/session";
import type { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import type { AttemptFailure } from "@usine/core/attempt/failure";
import {
  type Brand,
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Match,
  Option,
  Result,
  Schema,
  Scope,
  Semaphore,
} from "effect";

import type { Attachment } from "../attachment.ts";
import {
  type AttemptJournal,
  type CoordinatorSnapshot,
  decodeIntervention,
  type DelegationRecord,
  encodeIntervention,
  IdleSaved,
  QueuedInput,
  Supervision,
} from "../journal.ts";
import type { JournalError } from "../journal-error.ts";
import type { Outbox } from "../outbox.ts";
import { decodeOutcome, encodeEvent, type UnreadableRecord } from "../records.ts";
import {
  BLANK_REPORT_MESSAGE,
  ChildAtCapacity,
  ChildFailed,
  ChildInterrupted,
  ChildMisconfigured,
  ChildReported,
  type CoordinatorEvent,
  FIRST_ASSIGNMENT,
  ReservedReport,
} from "../rules.ts";
import { childSessionId } from "../sessions.ts";
import { type ChildDelivery, type DelegationOutcome, runChild, supervisionOf } from "./child.ts";

/**
 * An operator input that the coordinator couldn't apply. The reason is recorded in the transcript,
 * and the Attempt continues.
 */
class InterventionRefused extends Schema.TaggedError<
  InterventionRefused,
  Brand.Brand<"@usine/durable/coordinator/delegation/delegation/InterventionRefused">
>("@usine/durable/coordinator/InterventionRefused")("InterventionRefused", {
  message: Schema.NonEmptyString,
}) {}

const refuse = (message: string) => InterventionRefused.make({ message });

/** The second receipt's reason when a child stops before it reads a queued operator input. */
const UNREAD_INPUT =
  "The child stopped before it read this message. Send it again if it still applies.";

/** How long a process stop waits for a live child's turn to stop before its session closes. */
const CHILD_STOP_GRACE = Duration.seconds(10);

/** The transcript side of one operator input, which `Delegations.intervene` orders. */
export interface InputRecord {
  /**
   * Records the input in the transcript and returns its inbound sequence. Fails while no channel
   * relays the Attempt.
   */
  readonly receive: Effect.Effect<AttemptChannel.Sequence, AttemptFailure | JournalError>;
  /** Records the input's first receipt: the child's state, or the reason for the refusal. */
  readonly acknowledge: (
    inputSequence: AttemptChannel.Sequence,
    applied: Result.Result<AttemptChannel.InterventionState, string>,
  ) => Effect.Effect<void, AttemptFailure | JournalError>;
}

/**
 * The delegations of one Attempt that the event-driven coordinator runs, one at a time. The module
 * owns the live child, the operator input that a child queued and hasn't reported read, the stored
 * supervision of each child (Hold and pause), and the order of operator input, its receipts, and
 * the coordinator's transitions.
 */
export interface Delegations {
  /**
   * Runs delegation `record` of `spec` to the event that ends it, records the event on the
   * delegation, and returns it. A delegation that recorded its event before a restart doesn't run
   * again. Before it returns, sends every receipt that the ended child owes: the receipts of the
   * inputs it read, then the rejection of each stored input of a child that is no longer live.
   *
   * When the `execute` call is canceled, its sink fails, or the process stops, stops the child:
   * after a cancel or a sink failure the child stops while the call is attached, so its host
   * doesn't keep it for a resume, and a cancel also rejects the unread input. On a process stop the
   * call detaches first, so the child's harness releases its session for a later resume.
   */
  readonly run: (
    spec: AttemptChannel.RunSpec,
    record: DelegationRecord,
  ) => Effect.Effect<CoordinatorEvent, AttemptFailure | JournalError | UnreadableRecord>;
  /**
   * Applies operator input to its target child, or to the live or starting child for input
   * addressed to the parent. Stores the supervision and queued input that it implies before the
   * child applies it, and corrects them to what the child reports. `input` records the input and
   * its first receipt in order with the child's receipts and the coordinator's transitions.
   */
  readonly intervene: (
    intervention: AttemptChannel.Intervention,
    input: InputRecord,
  ) => Effect.Effect<void, AttemptFailure | JournalError>;
  /**
   * Commits a transition of the coordinator in order with operator input, so that no receipt
   * precedes `Started`, follows the terminal envelope, or falls between a transition's envelopes.
   */
  readonly commit: <A, E, R>(transition: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** Returns the supervision that `action` leaves a child with, from `previous`. */
const impliedSupervision = (previous: Supervision, action: AttemptChannel.OperatorAction) =>
  Supervision.make({
    sessionId: previous.sessionId,
    held:
      action._tag === "OperatorMessage"
        ? true
        : action._tag === "Release" || (action._tag === "Steer" && action.release === true)
          ? false
          : previous.held,
    paused:
      action._tag === "Interrupt"
        ? true
        : action._tag === "Release" || action._tag === "ReturnAnswer"
          ? previous.paused
          : false,
  });

const sameSupervision = (left: Supervision, right: Supervision) =>
  left.held === right.held && left.paused === right.paused;

/**
 * Runs a journal write that corrects the stored state after the child decided. A failure is
 * logged and leaves the input's outcome as the child decided it.
 */
const correct = <A>(
  message: string,
  fields: {
    readonly attemptId: AttemptId;
    readonly sessionId: AgentSessionId;
    readonly inputSequence: AttemptChannel.Sequence;
    readonly action: AttemptChannel.OperatorAction["_tag"];
  },
  write: Effect.Effect<A, JournalError>,
) =>
  write.pipe(
    Effect.asVoid,
    Effect.catchTag("JournalError", (error) =>
      Effect.logError(message, { ...fields, message: error.message }),
    ),
  );

const nonEmpty = (text: string, fallback: string) => (text.trim() === "" ? fallback : text);

const reservedEvent = (
  child: ChildSessionCount,
  kind: ReservedReport["kind"],
  report: AgentReport,
): CoordinatorEvent =>
  ChildReported.make({
    child,
    report: reportText(report),
    answeredOperator: false,
    reserved: Option.some(
      ReservedReport.make({ kind, message: nonEmpty(report.message, BLANK_REPORT_MESSAGE) }),
    ),
  });

/**
 * Returns the event for a session error of child `child`: a model that the harness
 * doesn't offer is a configuration failure, a request that the harness refused is a `failed` report
 * with the harness's message, and any other error is a launch or transport failure.
 */
const failureEvent = (child: ChildSessionCount, error: AgentSessionError): CoordinatorEvent => {
  const message = nonEmpty(error.message, "The child session failed");
  if (error._tag === "HarnessRefusedError")
    return reservedEvent(
      child,
      "failed",
      AgentResultError.make({ sessionId: error.sessionId, message }),
    );
  return error._tag === "UnknownModelError"
    ? ChildMisconfigured.make({ child, harness: error.harness, model: error.model, message })
    : ChildFailed.make({ child, message });
};

/** Returns the event that ends delegation `child` with `outcome`. */
const eventOf = (child: ChildSessionCount, outcome: DelegationOutcome): CoordinatorEvent =>
  Match.valueTags(outcome, {
    Reported: ({ report, answeredOperator }): CoordinatorEvent =>
      ChildReported.make({ child, report, answeredOperator, reserved: Option.none() }),
    Reserved: ({ report }) =>
      Match.valueTags(report, {
        AgentCapacityError: ({ message, resetsAt }): CoordinatorEvent =>
          ChildAtCapacity.make({
            child,
            message: nonEmpty(message, "The model provider refused the child for lack of capacity"),
            resetsAt,
          }),
        AgentBlockedError: (blocked) => reservedEvent(child, "blocked", blocked),
        AgentQuestionError: (question) => reservedEvent(child, "question", question),
        AgentResultError: (failed) => reservedEvent(child, "failed", failed),
      }),
    Interrupted: ({ reason }): CoordinatorEvent =>
      ChildInterrupted.make({ child, reason: nonEmpty(reason, "the child stopped") }),
  });

/**
 * Returns the delegations of Attempt `attemptId`, which no `execute` call relays yet. Receipts for
 * read inputs run in fibers of `scope`, because a child can report a read while `intervene` holds
 * the order.
 */
export const delegationsFor = Effect.fn("Delegations.make")(function* (
  attempt: {
    readonly attemptId: AttemptId;
    readonly journal: AttemptJournal["Service"];
    readonly backend: ChildBackend["Service"];
    readonly outbox: Outbox;
    readonly attachment: Attachment;
  },
  scope: Scope.Scope,
) {
  const { attemptId, journal, backend, outbox, attachment } = attempt;
  yield* Effect.annotateCurrentSpan({ attemptId });
  const routing = yield* Semaphore.make(1);
  const deliveries = yield* FiberSet.make<void, never>().pipe(Scope.provide(scope));
  /** The live children by session ID. */
  const children = new Map<AgentSessionId, RunningSession>();
  // Replaced after each change; a waiter reads it before it checks, so it misses no change.
  let changed = yield* Deferred.make<void>();
  /** Wakes the operator input that waits for the open delegation's child. */
  const childChanged = Effect.gen(function* () {
    const previous = changed;
    changed = yield* Deferred.make<void>();
    yield* Deferred.succeed(previous, undefined);
  });

  const snapshot = journal.load(attemptId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.die(new Error(`Attempt ${attemptId} has no journal`)),
        onSome: Effect.succeed,
      }),
    ),
  );

  /** Makes `child` the live child until the scope closes. */
  const live = (child: RunningSession) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        children.set(child.session.id, child);
      }).pipe(Effect.andThen(childChanged)),
      () => Effect.sync(() => children.delete(child.session.id)),
    );

  /**
   * Sends the stored input's second receipt and forgets the input in the same journal write, so a
   * stop can't send the receipt twice or keep an input it settled. The caller holds the permit.
   */
  const receipt = (
    inputSequence: AttemptChannel.Sequence,
    intervention: AttemptChannel.Intervention,
    delivered: Option.Option<AttemptChannel.InterventionState>,
  ) =>
    outbox.commit(
      [
        Option.match(delivered, {
          onSome: (state): AttemptChannel.OutboundPayload =>
            AttemptChannel.InterventionApplied.make({ inputSequence, intervention, state }),
          onNone: () =>
            AttemptChannel.InterventionRejected.make({
              inputSequence,
              intervention,
              message: UNREAD_INPUT,
            }),
        }),
      ],
      (outbound) => journal.forgetInput(attemptId, inputSequence, outbound),
    );

  /**
   * Sends the second receipt for an input that a child queued and then read, unless it was already
   * sent. While no `execute` call is attached, the input stays stored for the child that resumes
   * it. The caller holds the permit.
   */
  const delivered = Effect.fn("Delegations.delivered")(
    function* (delivery: ChildDelivery) {
      const { inputSequence, intervention } = delivery;
      const fields = { attemptId, inputSequence, action: intervention.action._tag };
      yield* Effect.annotateCurrentSpan(fields);
      const stored = yield* snapshot;
      if (!stored.inputs.some((input) => input.inputSequence === inputSequence))
        return yield* Effect.logInfo(
          "A child reported an operator input already settled; it gets no second receipt",
          fields,
        );
      if (!(yield* outbox.attached))
        return yield* Effect.logInfo(
          "No execute call relays the Attempt; the read operator input stays stored for the resumed child",
          fields,
        );
      yield* receipt(inputSequence, intervention, delivery.delivered);
      yield* Effect.logInfo("The child read a queued operator input", fields);
    },
    (effect, delivery) =>
      effect.pipe(
        Effect.catch((failure) =>
          Effect.logError("Could not send the second receipt of an operator input", {
            attemptId,
            inputSequence: delivery.inputSequence,
            errorTag: failure._tag,
            message: failure.message,
          }),
        ),
      ),
  );

  // An input that the child didn't read stays stored: the resumed child reads it after a process
  // stop, and `settle` rejects it once the child's delegation ends.
  const delivery = (report: ChildDelivery) =>
    Option.isSome(report.delivered)
      ? FiberSet.run(deliveries, routing.withPermits(1)(delivered(report))).pipe(Effect.asVoid)
      : Effect.logInfo(
          "The child stopped before it read a queued operator input; the input stays stored",
          { attemptId, inputSequence: report.inputSequence },
        );

  /** Rejects the stored inputs of children that are no longer live. The caller holds the permit. */
  const rejectUnread = Effect.fn("Delegations.rejectUnread")(function* () {
    yield* Effect.annotateCurrentSpan({ attemptId });
    for (const input of (yield* snapshot).inputs) {
      if (children.has(input.sessionId)) continue;
      const fields = {
        attemptId,
        inputSequence: input.inputSequence,
        sessionId: input.sessionId,
      };
      const decoded = yield* decodeIntervention(input.intervention).pipe(Effect.result);
      if (Result.isFailure(decoded)) {
        yield* Effect.logWarning(
          "Forgot a queued operator input that no longer decodes; it gets no second receipt",
          fields,
        );
        yield* journal.forgetInput(attemptId, input.inputSequence, []);
        continue;
      }
      yield* receipt(input.inputSequence, decoded.success, Option.none());
      yield* Effect.logWarning(
        "The child ended before it read a queued operator input; the input is rejected",
        fields,
      );
    }
  });

  /**
   * Sends the receipts that ended children owe: it waits for the receipts of read inputs, then
   * rejects the stored inputs of children that are no longer live.
   */
  const settle = FiberSet.awaitEmpty(deliveries).pipe(
    Effect.andThen(routing.withPermits(1)(rejectUnread())),
  );

  /**
   * Stops delegation `child` when its `execute` call is interrupted. After a cancel or a sink
   * failure, nothing resumes the child, so its delegation is interrupted while the call is attached
   * and the child's host stops it. Otherwise, as on a process stop, the call detaches first, so the
   * child's harness releases its session for a later resume. A live child's delegation then aborts
   * as on a cancel; any other delegation is interrupted.
   */
  const stop = <A, E>(
    child: ChildSessionCount,
    stopping: Deferred.Deferred<void>,
    running: Fiber.Fiber<A, E>,
  ) =>
    Effect.gen(function* () {
      const annotations = { attemptId, child };
      const ended = yield* attachment.ending;
      if (Option.isSome(ended)) {
        yield* Effect.logInfo("The execute call ended for good; its child stops without a resume", {
          ...annotations,
          reason: ended.value,
        });
        yield* Fiber.interrupt(running);
        return;
      }
      yield* attachment.release;
      if (!children.has(childSessionId(attemptId, child))) {
        yield* Effect.logInfo("The execute call stopped before its child ran", annotations);
        return;
      }
      yield* Effect.logInfo("The execute call stopped; stopping its live child", annotations);
      yield* Deferred.succeed(stopping, undefined);
      const stopped = yield* Fiber.await(running).pipe(Effect.timeoutOption(CHILD_STOP_GRACE));
      if (Option.isNone(stopped))
        yield* Effect.logWarning("The child didn't stop in time; its delegation is interrupted", {
          ...annotations,
          grace: Duration.format(CHILD_STOP_GRACE),
        });
    });

  const run = Effect.fn("Delegations.run")(function* (
    spec: AttemptChannel.RunSpec,
    record: DelegationRecord,
  ) {
    yield* Effect.annotateCurrentSpan({ attemptId, child: record.number });
    if (Option.isSome(record.outcome)) {
      yield* Effect.logInfo("Handling the outcome the child recorded before a restart", {
        attemptId,
        child: record.number,
      });
      yield* settle;
      return yield* decodeOutcome(attemptId, record.outcome.value);
    }
    const stopping = yield* Deferred.make<void>();
    const running = yield* runChild({
      journal,
      backend,
      outbox,
      attachment,
      spec,
      number: record.number,
      assignment: Option.getOrElse(record.assignment, () => FIRST_ASSIGNMENT),
      aborted: Effect.raceFirst(attachment.canceled, Deferred.await(stopping)),
      live,
      delivery,
    }).pipe(Effect.forkChild({ startImmediately: true }));
    const ended = yield* Fiber.await(running).pipe(
      Effect.onInterrupt(() => stop(record.number, stopping, running)),
    );
    if (Exit.isFailure(ended) && Cause.hasInterruptsOnly(ended.cause)) {
      // A cancel aborted the child; its unread inputs get their rejection before `Interrupted`.
      const ending = yield* attachment.ending;
      if (Option.contains(ending, "canceled"))
        yield* settle.pipe(
          Effect.catch((failure) =>
            Effect.logWarning(
              "Could not reject the unread operator inputs of the canceled Attempt",
              { attemptId, errorTag: failure._tag, message: failure.message },
            ),
          ),
        );
      return yield* Effect.interrupt;
    }
    const event = yield* ended.pipe(
      Effect.map((outcome) => eventOf(record.number, outcome)),
      Effect.catchIf(Schema.is(AgentSessionError), (error) =>
        Effect.succeed(failureEvent(record.number, error)),
      ),
    );
    // Recorded before the receipts, so a restart after a lost receipt doesn't run the child again.
    const encoded = yield* encodeEvent(event);
    const recorded = yield* journal.settleDelegation(attemptId, record.number, encoded);
    yield* Effect.logInfo("The coordinator's child ended", {
      attemptId,
      child: record.number,
      event: event._tag,
    });
    yield* settle;
    return yield* decodeOutcome(attemptId, recorded);
  }, Effect.ensuring(childChanged));

  /** Returns the delegation of child `sessionId` if its stored progress has an idle report. */
  const idleDelegation = (
    stored: Option.Option<CoordinatorSnapshot>,
    sessionId: AgentSessionId,
  ): Option.Option<DelegationRecord> =>
    Option.flatMap(stored, ({ delegations }) =>
      Option.fromUndefinedOr(
        delegations.find(
          ({ number, progress }) =>
            childSessionId(attemptId, number) === sessionId &&
            Option.exists(progress, ({ idle }) => Option.isSome(idle)),
        ),
      ),
    );

  /**
   * Stores the supervision and queued input that the input implies, applies it to its child, and
   * then corrects the stored state to what the child reports. Storing first keeps an input that
   * the child applied across a stop before the correction. The caller holds the permit.
   */
  const route = Effect.fn("Delegations.route")(function* (
    intervention: AttemptChannel.Intervention,
    inputSequence: AttemptChannel.Sequence,
  ) {
    const addressed = intervention.target;
    const running = [...children.values()];
    const [only] = running;
    const child =
      addressed._tag === "Child"
        ? Option.fromUndefinedOr(children.get(addressed.sessionId))
        : Option.fromUndefinedOr(running.length === 1 ? only : undefined);
    if (Option.isNone(child))
      return yield* refuse(
        addressed._tag === "Child"
          ? "This session is no longer live"
          : running.length === 0
            ? "This attempt has no live child session to receive the input"
            : "This attempt has several live child sessions; address one of them",
      );
    const sessionId = child.value.session.id;
    const fields = { attemptId, sessionId, inputSequence, action: intervention.action._tag };
    yield* Effect.annotateCurrentSpan(fields);
    const forwardedTo = addressed._tag === "Parent" ? Option.some(sessionId) : Option.none();
    const action = intervention.action;
    const message = action._tag === "Steer" || action._tag === "OperatorMessage";
    const stored = yield* journal.load(attemptId);
    const previous = supervisionOf(stored, sessionId);
    const implied = impliedSupervision(previous, action);
    const supervise = (supervision: Supervision) => journal.supervise(attemptId, supervision);
    // Restores the stored state when the child doesn't apply the input.
    const unstage = correct(
      "Could not restore the stored state of a child that didn't apply operator input",
      fields,
      Effect.andThen(
        sameSupervision(previous, implied) ? Effect.void : supervise(previous),
        message ? journal.forgetInput(attemptId, inputSequence, []) : Effect.void,
      ),
    );
    yield* Effect.gen(function* () {
      if (message)
        yield* journal.queueInput(
          attemptId,
          QueuedInput.make({
            inputSequence,
            sessionId,
            intervention: yield* encodeIntervention(intervention).pipe(Effect.orDie),
          }),
          implied,
        );
      else if (!sameSupervision(previous, implied)) yield* supervise(implied);
    }).pipe(Effect.onError(() => unstage));
    const applied = yield* child.value
      .intervene(action, (read) =>
        delivery({
          inputSequence,
          intervention,
          delivered: Option.map(read, (when) =>
            AttemptChannel.InterventionState.make({ ...when, forwardedTo }),
          ),
        }),
      )
      .pipe(Effect.result);
    if (Result.isFailure(applied)) {
      yield* unstage;
      return yield* refuse(applied.failure.message);
    }
    const state = AttemptChannel.InterventionState.make({ ...applied.success, forwardedTo });
    const actual = Supervision.make({ sessionId, held: state.held, paused: state.paused });
    if (!sameSupervision(actual, implied)) {
      yield* Effect.logInfo("The child's supervision differs from what the input implies", {
        ...fields,
        held: actual.held,
        paused: actual.paused,
      });
      yield* correct(
        "Could not store the supervision that the child reported",
        fields,
        supervise(actual),
      );
    }
    if (state.queued)
      yield* Effect.logInfo(
        "The working child reads the operator input at its next boundary",
        fields,
      );
    else if (message)
      yield* correct(
        "Could not forget an operator input that the child read at once",
        fields,
        // The input replaced the child's idle report, which a restart without the input returns.
        // The child's event that clears the report can arrive after this.
        Effect.andThen(
          Option.match(idleDelegation(stored, sessionId), {
            onNone: () => Effect.void,
            onSome: ({ number }) =>
              journal.saveProgress(attemptId, number, IdleSaved.make({ report: Option.none() })),
          }),
          journal.forgetInput(attemptId, inputSequence, []),
        ),
      );
    return state;
  });

  /**
   * Waits while the open delegation's child is starting, as after a reattachment, so that input
   * addressed to the parent reaches the child instead of a rejection. Returns once a child is live,
   * no delegation is open, or no `execute` call is attached.
   */
  const awaitChild = Effect.fn("Delegations.awaitChild")(function* (
    intervention: AttemptChannel.Intervention,
  ) {
    yield* Effect.annotateCurrentSpan({ attemptId, action: intervention.action._tag });
    let logged = false;
    while (true) {
      const next = changed;
      const call = yield* attachment.call;
      if (children.size > 0 || Option.isNone(call) || !(yield* outbox.attached)) return;
      const stored = yield* snapshot;
      const starting =
        stored.status._tag === "Open" &&
        stored.delegations.some(({ outcome }) => Option.isNone(outcome));
      if (!starting) return;
      if (!logged) {
        logged = true;
        yield* Effect.logInfo("Input addressed to the parent waits for the child to start", {
          attemptId,
          action: intervention.action._tag,
        });
      }
      // The outbox detaches before the call does, so a detached call ends the wait.
      yield* Deferred.await(next).pipe(Effect.raceFirst(attachment.detached(call.value)));
    }
  });

  const intervene = Effect.fn("Delegations.intervene")(function* (
    intervention: AttemptChannel.Intervention,
    input: InputRecord,
  ) {
    yield* Effect.annotateCurrentSpan({
      attemptId,
      target: intervention.target._tag,
      action: intervention.action._tag,
    });
    if (intervention.target._tag === "Parent") yield* awaitChild(intervention);
    yield* routing.withPermits(1)(
      Effect.gen(function* () {
        const inputSequence = yield* input.receive;
        const applied = yield* route(intervention, inputSequence).pipe(
          Effect.catchTag("JournalError", (error) => Effect.fail(refuse(error.message))),
          Effect.result,
        );
        yield* input.acknowledge(
          inputSequence,
          Result.mapError(applied, ({ message }) => message),
        );
      }),
    );
  });

  return {
    run,
    intervene,
    commit: (transition) => routing.withPermits(1)(transition),
  } satisfies Delegations;
});
