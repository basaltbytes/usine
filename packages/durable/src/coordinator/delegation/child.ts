import { assembleChildPrompt } from "@usine/agents/prompt";
import {
  AgentBlockedError,
  type ChildBackend,
  AgentCapacityError,
  AgentQuestionError,
  AgentResultError,
  AgentSessionError,
  ChildRequest,
  ChildSessionJournal,
  ChildSessionLifecycle,
  ContinuationMismatchError,
  type RunningSession,
  SessionOperationError,
  WorkingDirectory,
} from "@usine/agents/runtime";
import { StoredBrain } from "@usine/core/agent/brain";
import {
  type AgentSessionEvent,
  AgentSessionId,
  ChildSession,
  type ChildSessionCount,
  HarnessSession,
  SessionFinished,
  SessionStarted,
} from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { repositoryTrustFields, trustsRepository } from "@usine/core/attempt/trust";
import { MachineId, WorkerName } from "@usine/core/worker";
import {
  type Brand,
  DateTime,
  Effect,
  Struct,
  Exit,
  Fiber,
  Option,
  Ref,
  Result,
  Schema,
  type Scope,
  Stream,
} from "effect";

import type { Attachment } from "../attachment.ts";
import {
  type AttemptJournal,
  ContinuationsSaved,
  type CoordinatorSnapshot,
  decodeIntervention,
  IdleSaved,
  Launched,
  OutputSaved,
  type ProgressChange,
  Prompted,
  ReceiptsSaved,
  SessionSaved,
  Supervision,
  ToolFinished,
  ToolStarted,
  UsageSaved,
} from "../journal.ts";
import type { JournalError } from "../journal-error.ts";
import type { Outbox } from "../outbox.ts";
import { childSessionId, parentSessionId } from "../sessions.ts";

/** The saved conversation and worker that belong to one durable delegation. */
export class SavedChild extends Schema.Class<
  SavedChild,
  Brand.Brand<"@usine/durable/coordinator/delegation/child/SavedChild">
>("@usine/durable/SavedChild")({
  session: Schema.Struct({
    id: ChildSession.fields.id,
    parentId: ChildSession.fields.parentId,
    agent: ChildSession.fields.agent,
    brain: StoredBrain,
  }),
  usage: ChildRequest.fields.usage,
  harnessSession: HarnessSession,
  worker: WorkerName,
  machine: Schema.OptionFromNullOr(MachineId),
}) {}

const Reported = Schema.TaggedStruct("Reported", {
  sessionId: AgentSessionId,
  /** The child's final message. */
  report: Schema.String,
  /** Whether the final message replies to the operator. */
  answeredOperator: Schema.Boolean,
});

const Reserved = Schema.TaggedStruct("Reserved", {
  sessionId: AgentSessionId,
  /** The blocker, question, failure, or capacity refusal that the child ended with. */
  report: Schema.Union([
    AgentResultError,
    AgentCapacityError,
    AgentBlockedError,
    AgentQuestionError,
  ]),
});

const Interrupted = Schema.TaggedStruct("Interrupted", {
  sessionId: AgentSessionId,
  reason: Schema.String,
});

/**
 * How one delegation ended: the child's report, a reserved report, or an interruption of a saved
 * child that can't continue.
 */
export const DelegationOutcome = Schema.Union([Reported, Reserved, Interrupted]);
export type DelegationOutcome = typeof DelegationOutcome.Type;

/** An operator input queued for a child and not yet reported read. */
export interface QueuedChildInput {
  readonly inputSequence: AttemptChannel.Sequence;
  readonly intervention: AttemptChannel.Intervention;
}

/**
 * A child's report that it read a queued operator input, with its state when it read it, or
 * `None` if it stopped first.
 */
export interface ChildDelivery extends QueuedChildInput {
  readonly delivered: Option.Option<AttemptChannel.InterventionState>;
}

/** One run of delegation `number`, as `Delegations.run` starts it. */
export interface ChildRun {
  readonly journal: AttemptJournal["Service"];
  readonly backend: ChildBackend["Service"];
  readonly outbox: Outbox;
  readonly attachment: Attachment;
  readonly spec: AttemptChannel.RunSpec;
  readonly number: ChildSessionCount;
  /** Supplemental context or a focused assignment within the rendered task. */
  readonly assignment: string;
  /** Completes when the delegation aborts, as on a cancel or a process stop. */
  readonly aborted: Effect.Effect<void>;
  /** Makes `child` the Attempt's live child until the scope closes. */
  readonly live: (child: RunningSession) => Effect.Effect<void, never, Scope.Scope>;
  /** Receives the child's report about a restored operator input. */
  readonly delivery: (delivery: ChildDelivery) => Effect.Effect<void>;
}

/** Returns the stored supervision of `sessionId`, or one that neither holds nor pauses it. */
export const supervisionOf = (
  snapshot: Option.Option<CoordinatorSnapshot>,
  sessionId: AgentSessionId,
) =>
  Option.getOrElse(
    Option.flatMap(snapshot, ({ supervision }) =>
      Option.fromUndefinedOr(supervision.find((found) => found.sessionId === sessionId)),
    ),
    () => Supervision.make({ sessionId, held: false, paused: false }),
  );

/** The characters of a child's output that the coordinator retains, from its end. */
const RETAINED_OUTPUT_CHARACTERS = 50_000;

const TASK_EXCERPT_CHARACTERS = 160;

const taskExcerpt = (task: string): string => {
  const collapsed = task.replace(/\s+/gu, " ").trim();
  return collapsed.length > TASK_EXCERPT_CHARACTERS
    ? `${collapsed.slice(0, TASK_EXCERPT_CHARACTERS)}…`
    : collapsed;
};

// Encoded values of these schemas are JSON.
const asJson = (
  value: typeof SavedChild.Encoded | typeof ChildRequest.fields.usage.Encoded,
): Effect.Effect<Schema.Json> => Schema.decodeEffect(Schema.Json)(value).pipe(Effect.orDie);

const reservedReports = [
  "AgentResultError",
  "AgentCapacityError",
  "AgentBlockedError",
  "AgentQuestionError",
] as const;

/**
 * Runs the child of one delegation from launch, or from its saved conversation on a replay, to its
 * outcome. Restores the saved child's supervision and unread operator inputs, forwards the child's
 * events to the outbox, and saves its progress in the attempt journal. A tool event commits with
 * its change to the child's in-flight calls in one transaction; an event that the outbox refuses
 * changes no in-flight call, so the saved calls are the ones that the transcript shows open.
 *
 * A replayed delegation whose earlier launch never returned launches again in the same slot if
 * it saved no conversation or the harness reports it unavailable with `SessionInterruptedError`.
 * An unreadable saved conversation or a changed worker, machine, checkout, harness, or harness
 * home returns `Interrupted`.
 *
 * Fails with `JournalError` when the journal fails outside a progress checkpoint, and with
 * `AgentSessionError` when a new delegation's child fails to launch or ends without a report; a
 * resumed delegation returns `Interrupted` instead.
 */
export const runChild = Effect.fn("Delegations.runChild")(function* (run: ChildRun) {
  const { journal, backend, outbox, attachment, spec, number, assignment } = run;
  const attemptId = spec.attemptId;
  const parentId = parentSessionId(attemptId);
  const excerpt = taskExcerpt(assignment);
  const save = (change: ProgressChange) => journal.saveProgress(attemptId, number, change);
  const relay = (event: AgentSessionEvent) =>
    outbox.relay([AttemptChannel.SessionEvent.make({ event })]);
  const start = yield* journal.startDelegation(attemptId, number);
  const previous = start.progress;
  yield* Effect.annotateCurrentSpan({
    attemptId,
    attemptedChildren: number,
    maxChildren: spec.maxChildren,
    parentSessionId: parentId,
  });
  const sessionId = childSessionId(attemptId, number);
  // A run that stopped before its launch returned and saved nothing left no child to resume, so
  // the delegation launches again in its slot instead of ending as interrupted.
  const neverLaunched = start.resumed && !previous.launched && Option.isNone(previous.saved);
  if (neverLaunched)
    yield* Effect.logInfo("The child's earlier launch didn't return; launching it again", {
      attemptId,
      sessionId,
    });
  let resumed = start.resumed && !neverLaunched;
  let output = "";
  const retain = (chunk: string) => {
    output = `${output}${chunk}`.slice(-RETAINED_OUTPUT_CHARACTERS);
  };
  /** Runs `effect` until the delegation aborts. On abort, runs `onAbort` and interrupts. */
  const untilAborted = <A, E, R>(effect: Effect.Effect<A, E, R>, onAbort: Effect.Effect<void, E>) =>
    Effect.raceFirst(
      effect,
      run.aborted.pipe(
        Effect.annotateLogs({ sessionId }),
        Effect.andThen(onAbort),
        Effect.andThen(Effect.interrupt),
      ),
    );
  const checkpoint = <A>(effect: Effect.Effect<A, JournalError>) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Child progress checkpoint failed; event forwarding continues", {
          attemptId,
          sessionId,
          operation: error.operation,
          cause: error.message,
        }),
      ),
      Effect.ignore,
    );
  const interrupted = (reason: string) =>
    Effect.gen(function* () {
      yield* journal.supervise(
        attemptId,
        Supervision.make({ sessionId, held: false, paused: false }),
      );
      yield* relay(
        SessionFinished.make({
          session: ChildSession.make({
            id: sessionId,
            parentId,
            agent: spec.agent.name,
            brain: spec.agent.brain,
          }),
        }),
      );
      yield* Effect.logWarning("Saved child call returns as interrupted", {
        attemptId,
        sessionId,
        reason,
      });
      return Interrupted.make({ sessionId, reason });
    });
  const restoredInputs = resumed
    ? yield* journal.load(attemptId).pipe(
        Effect.flatMap((snapshot) =>
          Effect.forEach(
            Option.match(snapshot, {
              onNone: () => [],
              onSome: ({ inputs }) => inputs.filter((input) => input.sessionId === sessionId),
            }),
            (input) =>
              decodeIntervention(input.intervention).pipe(
                Effect.map((intervention): QueuedChildInput => ({
                  inputSequence: input.inputSequence,
                  intervention,
                })),
              ),
          ),
        ),
        Effect.map((queued) => Result.succeed<ReadonlyArray<QueuedChildInput>>(queued)),
        Effect.catchTag("SchemaError", (error) => error.pipe(Result.fail, Effect.succeed)),
      )
    : Result.succeed([]);
  /** The restored inputs that the child hasn't reported read. */
  const unsettled = yield* Ref.make<ReadonlyArray<QueuedChildInput>>(
    Result.isSuccess(restoredInputs) ? restoredInputs.success : [],
  );
  // An input that the child didn't read stays stored: the resumed child reads it after a process
  // stop, and the delegation's settlement rejects it once its run ends.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const inputs = yield* Ref.getAndSet(unsettled, []);
      if (inputs.length === 0) return;
      yield* Effect.logInfo(
        (yield* attachment.isAttached)
          ? "The child call ended before it read its restored operator inputs"
          : "Leaving restored operator inputs for the next relay",
        { attemptId, sessionId, inputs: inputs.length },
      );
    }),
  );
  if (Result.isFailure(restoredInputs))
    return yield* interrupted("the saved operator messages no longer decode");
  if (resumed) retain(previous.output);
  const decoded = yield* Option.match(previous.saved, {
    onNone: () => Effect.succeedNone,
    onSome: (value) => Schema.decodeUnknownEffect(SavedChild)(value).pipe(Effect.asSome),
  }).pipe(Effect.result);
  if (Result.isFailure(decoded))
    return yield* interrupted("the saved conversation no longer decodes");
  const saved = decoded.success;
  if (resumed && Option.isNone(saved))
    return yield* interrupted("the child did not commit a saved conversation");
  if (!(yield* attachment.isAttached)) {
    yield* Effect.logInfo(
      "Waiting for execute to supply the Attempt's child host and environment before spawning a child",
      { attemptId },
    );
  }
  // An abort, such as the harness closing at shutdown, ends a wait for a released Attempt.
  const attached = yield* untilAborted(
    attachment.next,
    Effect.logInfo(
      "Abandoning the child spawn of an aborted delegation; no execute call supplied the child host",
      { attemptId, sessionId },
    ),
  );
  const request = attached.request;
  const lifecycle = ChildSessionLifecycle.of({ isStopping: attached.stopped });
  if (
    Option.isSome(saved) &&
    (saved.value.worker !== request.worker ||
      saved.value.harnessSession.cwd !== request.cwd ||
      Option.getOrNull(saved.value.machine) !== Option.getOrNull(request.machine))
  )
    return yield* interrupted("the original worker, machine, or checkout is unavailable");
  // Read when each child starts, so a preflight that ran after the Attempt launched applies.
  const session = ChildSession.make({
    ...(Option.isSome(saved)
      ? saved.value.session
      : { id: sessionId, parentId, agent: spec.agent.name, brain: spec.agent.brain }),
    gatewayCredential: yield* request.gatewayCredential,
  });
  const stored = yield* journal.load(attemptId);
  const { held, paused } = supervisionOf(stored, sessionId);
  const unread = restoredInputs.success.flatMap(({ intervention }) => {
    const action = intervention.action;
    return action._tag === "Steer" || action._tag === "OperatorMessage"
      ? [{ id: action.id, message: action.message }]
      : [];
  });
  const idle = previous.idle;
  if (held || paused || Option.isSome(idle))
    yield* Effect.logInfo("Restoring the child's operator supervision before launch", {
      attemptId,
      sessionId,
      held,
      paused,
      idle: Option.isSome(idle),
    });
  if (Option.isSome(saved) && Option.isSome(saved.value.usage))
    yield* Effect.logInfo("Restoring the child's committed usage before launch", {
      attemptId,
      sessionId,
      totalTokens: saved.value.usage.value.totalTokens,
      costUsd: saved.value.usage.value.costUsd,
    });
  const childRequest = ChildRequest.make({
    session,
    cwd: WorkingDirectory.make(request.cwd),
    ...Struct.pick(request, ["hostTools"]),
    environment: request.environment,
    host: request.host,
    worker: request.worker,
    machine: request.machine,
    maxBackgroundWaitMinutes: spec.maxBackgroundWaitMinutes,
    allowUsageCredits: spec.allowUsageCredits,
    trustsRepository: trustsRepository(spec.repositoryTrust),
    resume: Option.map(saved, (child) => child.harnessSession),
    usage: Option.flatMap(saved, (child) => child.usage),
    held,
    paused,
    idle,
    idleAnsweredOperator: Option.isSome(idle) && previous.idleAnsweredOperator,
    prompted: previous.prompted,
    continuations: previous.continuations,
    receipts: previous.receipts,
    inFlight: previous.inFlight,
    unread,
    prompt: assembleChildPrompt({
      baseCommit: spec.baseCommit,
      agent: spec.agent.name,
      persona: spec.agent.persona,
      task: spec.task,
      context: assignment,
    }),
  });
  if (Option.isSome(saved) && saved.value.session.brain.harness !== spec.agent.brain.harness) {
    const stopped = yield* backend.stop(childRequest).pipe(
      Effect.provideService(ChildSessionLifecycle, lifecycle),
      Effect.tapError((error) =>
        Effect.logError("Could not stop the saved child before refusing continuation", {
          sessionId,
          harness: saved.value.session.brain.harness,
          message: error.message,
        }),
      ),
      Effect.result,
    );
    if (Result.isFailure(stopped))
      return yield* interrupted(
        `the saved child may still be running because stopping it before the harness change failed: ${stopped.failure.message}`,
      );
    const mismatch = ContinuationMismatchError.make({
      sessionId,
      field: "harness",
      message: `harness mismatch (saved ${saved.value.session.brain.harness}, current ${spec.agent.brain.harness})`,
    });
    return yield* interrupted(mismatch.message);
  }
  yield* Effect.annotateCurrentSpan({ agent: session.agent, sessionId: session.id });
  yield* Effect.logInfo(
    "Spawning child session with the rendered task and supplemental parent context",
    {
      attemptedChildren: number,
      maxChildren: spec.maxChildren,
      sessionId: session.id,
      taskCharacters: spec.task.length,
      contextCharacters: assignment.length,
      taskExcerpt: excerpt,
    },
  );
  yield* Effect.logInfo("Passing the attempt's repository trust to the child's harness", {
    attemptId,
    sessionId,
    harness: session.brain.harness,
    resumed: Option.isSome(saved),
    ...repositoryTrustFields(spec.repositoryTrust),
  });
  const logInfrastructureFailure = (error: AgentSessionError) =>
    !resumed && (error._tag === "SessionOperationError" || error._tag === "SessionInterruptedError")
      ? Effect.logWarning("Child infrastructure failure requires an automatic retry", {
          attemptId,
          sessionId,
          message: error.message,
        })
      : Effect.void;
  const journalError = (cause: JournalError) =>
    SessionOperationError.make({
      operation: "launch",
      sessionId: Option.some(sessionId),
      message: cause.message,
      cause,
    });
  const saveSession = (recovery: typeof SavedChild.Encoded, beforePrompt: boolean) =>
    asJson(recovery).pipe(
      Effect.flatMap((json) => save(SessionSaved.make({ saved: json, beforePrompt }))),
    );
  const sessionJournal = ChildSessionJournal.of({
    started: Effect.fn("Delegations.saveSession")(function* (reference) {
      yield* Effect.annotateCurrentSpan({ attemptId, sessionId });
      const recovery = yield* Schema.encodeEffect(SavedChild)(
        SavedChild.make({
          session: {
            id: session.id,
            parentId: session.parentId,
            agent: session.agent,
            brain: session.brain,
          },
          usage: childRequest.usage,
          harnessSession: reference,
          worker: request.worker,
          machine: request.machine,
        }),
      ).pipe(Effect.orDie);
      yield* saveSession(recovery, true).pipe(Effect.mapError(journalError));
    }),
    prompted: Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ attemptId, sessionId });
      yield* save(Prompted.make({})).pipe(Effect.mapError(journalError));
    }).pipe(Effect.withSpan("Delegations.savePrompted")),
    continued: Effect.fn("Delegations.saveContinuations")(function* (timestamps) {
      yield* Effect.annotateCurrentSpan({ attemptId, sessionId });
      yield* save(ContinuationsSaved.make({ timestamps })).pipe(Effect.mapError(journalError));
    }),
    received: Effect.fn("Delegations.saveReceipts")(function* (items) {
      yield* Effect.annotateCurrentSpan({ attemptId, sessionId });
      yield* save(ReceiptsSaved.make({ items })).pipe(Effect.mapError(journalError));
    }),
    delivered: (id, delivered) =>
      Ref.modify(unsettled, (inputs) => {
        const input = inputs.find(
          ({ intervention }) =>
            (intervention.action._tag === "Steer" ||
              intervention.action._tag === "OperatorMessage") &&
            intervention.action.id === id,
        );
        return input === undefined
          ? [Option.none<QueuedChildInput>(), inputs]
          : [Option.some(input), inputs.filter((queued) => queued !== input)];
      }).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (input) =>
              run.delivery({
                ...input,
                delivered: Option.map(delivered, (state) =>
                  AttemptChannel.InterventionState.make({
                    ...state,
                    forwardedTo:
                      input.intervention.target._tag === "Parent"
                        ? Option.some(sessionId)
                        : Option.none(),
                  }),
                ),
              }),
          }),
        ),
      ),
  });
  const launched = Effect.gen(function* () {
    // Annotate logs with the Attempt because a delegation runs outside the Attempt's fiber. An
    // abort interrupts a launch that is still waiting through retry delays.
    const child = yield* untilAborted(
      backend.launch(childRequest).pipe(
        Effect.catchTag("SessionInterruptedError", (error) =>
          Effect.gen(function* () {
            if (previous.launched || Option.isNone(childRequest.resume)) return yield* error;
            yield* Effect.logInfo(
              "The unfinished launch's saved conversation is unavailable; launching again in its slot",
              { attemptId, sessionId, reason: error.message },
            );
            resumed = false;
            return yield* backend.launch(
              ChildRequest.make({
                ...childRequest,
                resume: Option.none(),
                prompted: false,
                continuations: [],
                inFlight: [],
                idle: Option.none(),
                idleAnsweredOperator: false,
              }),
            );
          }),
        ),
        Effect.provideService(ChildSessionLifecycle, lifecycle),
        Effect.provideService(ChildSessionJournal, sessionJournal),
        Effect.tapError(logInfrastructureFailure),
        Effect.annotateLogs({ attemptId, worker: request.worker }),
      ),
      Effect.logInfo("Abandoning the child launch of an aborted delegation", {
        sessionId: session.id,
      }),
    );
    yield* save(Launched.make({}));
    yield* run.live(child);
    yield* Effect.addFinalizer((exit) =>
      Exit.isFailure(exit)
        ? Effect.logWarning("Child session ended before returning a result", {
            sessionId: session.id,
          }).pipe(Effect.andThen(relay(SessionFinished.make({ session: child.session }))))
        : Effect.void,
    );
    let cumulativeUsage = childRequest.usage;
    const forward = (event: AgentSessionEvent) =>
      Effect.gen(function* () {
        // A tool event commits with the change to the child's in-flight calls.
        if (event._tag === "ToolStarted" || event._tag === "ToolFinished")
          return yield* outbox.relay([AttemptChannel.SessionEvent.make({ event })], (outbound) =>
            journal.reserveWithProgress(
              attemptId,
              outbound,
              number,
              event._tag === "ToolStarted"
                ? ToolStarted.make({ callId: event.callId, tool: event.tool })
                : ToolFinished.make({ callId: event.callId }),
            ),
          );
        if (
          event._tag === "SessionIdle" ||
          event._tag === "SessionResumed" ||
          event._tag === "SessionFinished"
        )
          yield* checkpoint(
            event._tag === "SessionIdle"
              ? save(
                  IdleSaved.make({
                    report: event.message,
                    answeredOperator: event.answeredOperator,
                  }),
                )
              : save(IdleSaved.make({ report: Option.none(), answeredOperator: false })),
          );
        if (
          event._tag === "SessionStarted" &&
          event.session._tag === "ChildSession" &&
          Option.isSome(event.harnessSession)
        ) {
          const recovery = yield* Schema.encodeEffect(SavedChild)(
            SavedChild.make({
              session: {
                id: event.session.id,
                parentId: event.session.parentId,
                agent: event.session.agent,
                brain: event.session.brain,
              },
              usage: cumulativeUsage,
              harnessSession: event.harnessSession.value,
              worker: request.worker,
              machine: request.machine,
            }),
          ).pipe(Effect.orDie);
          yield* checkpoint(saveSession(recovery, false));
        }
        if (event._tag === "SessionTokensUpdated") {
          cumulativeUsage = Option.some(event);
          const usage = yield* Schema.encodeEffect(ChildRequest.fields.usage)(cumulativeUsage).pipe(
            Effect.orDie,
          );
          yield* checkpoint(
            asJson(usage).pipe(Effect.flatMap((json) => save(UsageSaved.make({ usage: json })))),
          );
        }
        if (event._tag === "TextOutput") {
          retain(`${event.text}\n`);
          yield* checkpoint(save(OutputSaved.make({ output })));
        }
        const recorded =
          event._tag === "SessionStarted"
            ? SessionStarted.make({
                ...event,
                ...(resumed
                  ? { serverRestarted: true }
                  : { prompt: Option.some(childRequest.prompt) }),
              })
            : event;
        yield* relay(recorded);
      });
    // These errors end the stream with the same report the child's result contains, so they are
    // ignored here.
    const forwarding = yield* child.events.pipe(
      Stream.runForEach(forward),
      Effect.catchTag(reservedReports, () => Effect.void),
      Effect.forkScoped,
    );
    const outcome = yield* untilAborted(
      child.result.pipe(
        Effect.tapError(logInfrastructureFailure),
        Effect.map(Result.succeed),
        Effect.catchTag(reservedReports, (report) => report.pipe(Result.fail, Effect.succeed)),
      ),
      Effect.logInfo("Interrupting the child of an aborted delegation", {
        sessionId: session.id,
      }).pipe(Effect.andThen(child.interrupt)),
    );
    yield* Fiber.join(forwarding);
    return yield* Result.match(outcome, {
      onFailure: (report) =>
        Effect.gen(function* () {
          yield* Effect.logInfo("Child session returned a reserved report", {
            sessionId: session.id,
            report: report._tag,
            resetsAt:
              report._tag === "AgentCapacityError"
                ? Option.getOrUndefined(Option.map(report.resetsAt, DateTime.formatIso))
                : undefined,
          });
          yield* relay(SessionFinished.make({ session: child.session }));
          return Reserved.make({ sessionId: session.id, report });
        }),
      onSuccess: (result) =>
        Effect.logInfo("Child session returned its report", {
          sessionId: session.id,
          answeredOperator: result.answeredOperator,
        }).pipe(
          Effect.as(
            Reported.make({
              sessionId: session.id,
              report: result.message,
              answeredOperator: result.answeredOperator,
            }),
          ),
        ),
    });
  }).pipe(Effect.scoped);
  return yield* launched.pipe(
    Effect.catchIf(Schema.is(AgentSessionError), (error) =>
      Effect.gen(function* () {
        // A replacement would send the content that the harness refused again.
        if (!resumed || error._tag === "HarnessRefusedError") return yield* error;
        return yield* interrupted(error.message);
      }),
    ),
  );
}, Effect.scoped);
