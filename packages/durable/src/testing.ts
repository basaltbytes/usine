import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import {
  type FauxModelDefinition,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ModelRef } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  AgentBlockedError,
  AgentCapacityError,
  AgentQuestionError,
  type AgentReport,
  harnessFailure,
  type AgentSessionError,
  ChildBackend,
  type ChildRequest,
  ChildSessionLifecycle,
  type OnDelivery,
  reportText,
  type RunningSession,
  SessionOperationError,
  SessionResult,
} from "@usine/agents/runtime";
import { ModelId } from "@usine/core/agent/brain";
import {
  type AgentSessionEvent,
  AgentSessionId,
  ParentSession,
  SessionFinished,
  SessionIdle,
  SessionResumed,
  SessionStarted,
  TextOutput,
} from "@usine/core/agent/session";
import type { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AgentFailure, type AttemptFailure, InfraFailure } from "@usine/core/attempt/failure";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import {
  type Cause,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  Queue,
  Schema,
  Stream,
} from "effect";
import {
  AttemptReport,
  type AttemptRequest,
  AttemptRuntime,
  type FinishedAttempt,
  ParentReported,
  ResultRecorded,
  StoredRequest,
} from "./attempt-runtime.ts";
import { keepNotice } from "./attempt/notices.ts";
import { layer as attemptRuntimeLayer } from "./attempt/runtime.ts";
import type { AttemptJournal } from "./coordinator/journal.ts";
import { memoryAttemptJournalLayer } from "./coordinator/memory.ts";
import { routerLayer } from "./coordinator/router.ts";
import { CoordinatorRuntime } from "./coordinator/runtime.ts";
import { WakeUp } from "./coordinator/wake-up.ts";
import { SUBAGENT_TOOL } from "./attempt/subagent.ts";
import {
  type DurableHarness,
  type DurableHarnessError,
  durableError,
  layer as durableHarnessLayer,
} from "./harness.ts";

export type ParentStep = FauxResponseStep;

/** The model ID that the testing layer serves. */
export const PARENT_MODEL = ModelId.make("faux/faux-1");

/** Returns a parent turn that calls the `subagent` tool with `task`. */
export const delegate = (task: string): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall(SUBAGENT_TOOL, { task })], { stopReason: "toolUse" });

/** Returns a parent turn whose final answer is `text`. */
export const answer = (text: string): AssistantMessage => fauxAssistantMessage([fauxText(text)]);

/** A scripted model runtime and its default parent model. */
export interface FauxParent {
  readonly credentials: { readonly route: "host-login" };
  readonly models: MutableModels;
  readonly defaultModel: Option.Option<ModelRef>;
}

/**
 * Returns pi-ai model access that answers requests with `steps` in order, at any reasoning effort
 * up to `high`. `contextWindow`, in tokens, replaces the faux model's default.
 */
export const fauxParent = (
  steps: ReadonlyArray<ParentStep>,
  contextWindow?: number,
): FauxParent => {
  const model: FauxModelDefinition = { id: "faux-1", reasoning: true };
  if (contextWindow !== undefined) model.contextWindow = contextWindow;
  const faux = fauxProvider({ models: [model] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([...steps]);
  const defaultModel: ModelRef = { provider: faux.provider.id, modelId: "faux-1" };
  return { models, defaultModel: Option.some(defaultModel), credentials: { route: "host-login" } };
};

/** A child launched by the stub backend and finished by the test. */
export interface StubChild {
  readonly request: ChildRequest;
  readonly emit: (event: AgentSessionEvent) => Effect.Effect<void>;
  /**
   * Reads the queued operator messages, then finishes with `message` as the report. Under a Hold,
   * the report is delayed until release. The report answers the operator if the child read an
   * operator message after its last emitted `ToolStarted`.
   */
  readonly reply: (message: string) => Effect.Effect<void>;
  /** Reads the queued operator messages, as a harness does at a turn boundary. */
  readonly readQueued: Effect.Effect<void>;
  /** Finishes with a blocked report, which fails the Attempt unless the parent relays it. */
  readonly block: (message: string) => Effect.Effect<void>;
  /**
   * Finishes by asking the operator `question`, which fails the Attempt unless the parent relays
   * it.
   */
  readonly ask: (question: string) => Effect.Effect<void>;
  /**
   * Finishes with a harness failure, which fails the Attempt with `AgentFailure` unless the parent
   * reports otherwise.
   */
  readonly fail: (message: string) => Effect.Effect<void>;
  /**
   * Finishes with a provider usage limit that resets at `resetsAt`, which fails the Attempt with
   * `ProviderCapacityFailure` even if the parent reports a blocker.
   */
  readonly limit: (message: string, resetsAt: DateTime.Utc) => Effect.Effect<void>;
  /**
   * Ends without a result, as a Claude child whose output stream fails: the parent's `subagent`
   * call fails with a `stream` `SessionOperationError` whose message is `message`.
   */
  readonly crash: (message: string) => Effect.Effect<void>;
  /** Completes when the parent's tool call interrupts the child (abort, cancel, or shutdown). */
  readonly interrupted: Effect.Effect<void>;
  /** Makes later turn interrupts never return, as a harness that doesn't answer them. */
  readonly stall: Effect.Effect<void>;
  /**
   * Completes when the child's session closes, with whether its lifecycle reported stopping then.
   * A host keeps a stopping child for a resume and stops any other child.
   */
  readonly closed: Effect.Effect<boolean>;
  readonly interventions: Effect.Effect<ReadonlyArray<AttemptChannel.OperatorAction>>;
}

/** The children launched by the stub backend, in launch order. */
export class StubChildren extends Context.Service<
  StubChildren,
  {
    readonly next: Effect.Effect<StubChild>;
    /** A retained child stopped without starting a turn. */
    readonly stopped: Effect.Effect<ChildRequest>;
  }
>()("@usine/durable/testing/StubChildren") {}

const launchStub = Effect.fn("StubChildBackend.launch")(function* (request: ChildRequest) {
  const session = request.session;
  const events = yield* Queue.make<AgentSessionEvent, AgentSessionError | Cause.Done>();
  const result = yield* Deferred.make<SessionResult, AgentSessionError>();
  const interrupted = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<boolean>();
  const lifecycle = yield* ChildSessionLifecycle.current;
  yield* Effect.addFinalizer(() =>
    lifecycle.isStopping.pipe(Effect.flatMap((stopping) => Deferred.succeed(closed, stopping))),
  );
  let stalled = false;
  const interventions: Array<AttemptChannel.OperatorAction> = [];
  let held = request.held;
  let paused = request.paused;
  // A resumed child restores its idle report and whether it answered the operator.
  let pending = request.idle;
  const queued: Array<OnDelivery> = [];
  // Like the shared conversation: whether the child read operator input after its last tool call.
  let answering = Option.isSome(request.idle) && request.idleAnsweredOperator;

  const stateNow = (isQueued: boolean) =>
    AttemptChannel.InterventionState.make({ held, paused, queued: isQueued });
  const readQueued = Effect.suspend(() => {
    const read = queued.splice(0);
    if (read.length > 0) answering = true;
    return Effect.forEach(read, (onDelivery) => onDelivery(Option.some(stateNow(false))), {
      discard: true,
    });
  });
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() =>
      Effect.forEach(queued.splice(0), (onDelivery) => onDelivery(Option.none()), {
        discard: true,
      }),
    ),
  );

  const emit = (event: AgentSessionEvent) =>
    Effect.sync(() => {
      if (event._tag === "ToolStarted") answering = false;
    }).pipe(Effect.andThen(Queue.offer(events, event)), Effect.asVoid);
  const finish = (message: string) =>
    Effect.gen(function* () {
      yield* emit(TextOutput.make({ session, text: message }));
      yield* emit(SessionFinished.make({ session }));
      yield* Queue.end(events);
      yield* Deferred.succeed(result, SessionResult.make({ message, answeredOperator: answering }));
    });
  const reply = (message: string) =>
    readQueued.pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (!held) return finish(message);
          pending = Option.some(message);
          return emit(
            SessionIdle.make({
              session,
              message: Option.some(message),
              answeredOperator: answering,
            }),
          );
        }),
      ),
    );
  const report = (error: AgentReport) =>
    Effect.gen(function* () {
      yield* readQueued;
      yield* emit(TextOutput.make({ session, text: reportText(error) }));
      yield* Queue.fail(events, error);
      yield* Deferred.fail(result, error);
    });
  const block = (message: string) =>
    report(AgentBlockedError.make({ sessionId: Option.some(session.id), message }));
  const ask = (question: string) =>
    report(AgentQuestionError.make({ sessionId: Option.some(session.id), message: question }));
  const fail = (message: string) => report(harnessFailure(Option.some(session.id), message));
  const limit = (message: string, resetsAt: DateTime.Utc) =>
    report(
      AgentCapacityError.make({
        sessionId: Option.some(session.id),
        message,
        resetsAt: Option.some(resetsAt),
      }),
    );
  const crash = (message: string) =>
    Effect.gen(function* () {
      const error = SessionOperationError.make({
        operation: "stream",
        sessionId: Option.some(session.id),
        message,
        cause: new Error("unexpected end of output"),
      });
      yield* Deferred.fail(result, error);
      yield* Queue.fail(events, error);
    });
  // A message to an idle or paused child starts its next turn; a working child queues it.
  const intervene = (action: AttemptChannel.OperatorAction, onDelivery: OnDelivery) =>
    Effect.gen(function* () {
      interventions.push(action);
      if (action._tag === "OperatorMessage" || action._tag === "Steer") {
        if (action._tag === "OperatorMessage") held = true;
        const stopped = Option.isSome(pending) || paused;
        paused = false;
        if (!stopped) {
          queued.push(onDelivery);
          return stateNow(true);
        }
        pending = Option.none();
        answering = true;
        yield* emit(SessionResumed.make({ session }));
      } else if (action._tag === "Release") {
        held = false;
        if (Option.isSome(pending)) yield* finish(pending.value);
      } else {
        paused = true;
      }
      return stateNow(false);
    });

  yield* emit(SessionStarted.make({ session }));
  const running: RunningSession = {
    session,
    events: Stream.fromQueue(events),
    result: Deferred.await(result),
    steer: () => Effect.void,
    interrupt: Deferred.succeed(interrupted, undefined).pipe(
      Effect.andThen(Effect.suspend(() => (stalled ? Effect.never : Queue.end(events)))),
      Effect.asVoid,
    ),
    intervene,
  };
  const child: StubChild = {
    request,
    emit,
    reply,
    readQueued,
    block,
    ask,
    fail,
    limit,
    crash,
    interrupted: Deferred.await(interrupted),
    stall: Effect.sync(() => {
      stalled = true;
    }),
    closed: Deferred.await(closed),
    interventions: Effect.sync(() => [...interventions]),
  };
  return { running, child };
});

/** A `ChildBackend` whose children the test drives through `StubChildren`. */
export const stubChildBackendLayer: Layer.Layer<ChildBackend | StubChildren> = Layer.effectContext(
  Effect.gen(function* () {
    const launched = yield* Queue.unbounded<StubChild>();
    const stopped = yield* Queue.unbounded<ChildRequest>();
    return Context.make(
      ChildBackend,
      ChildBackend.of({
        stop: (request) => Queue.offer(stopped, request).pipe(Effect.asVoid),
        launch: (request) =>
          launchStub(request).pipe(
            Effect.tap(({ child }) => Queue.offer(launched, child)),
            Effect.map(({ running }) => running),
          ),
      }),
    ).pipe(
      Context.add(
        StubChildren,
        StubChildren.of({ next: Queue.take(launched), stopped: Queue.take(stopped) }),
      ),
    );
  }),
);

export interface DurableTestingOptions {
  /** The SQLite file path. To simulate a restart, build another layer on the same file. */
  readonly database: string;
  /** The parent model's answers, one per request. */
  readonly parent: ReadonlyArray<ParentStep>;
  /** The parent model's context window in tokens, if not the faux default. */
  readonly contextWindow?: number;
}

export interface CoordinatorTestingOptions<E, R> {
  /**
   * The attempt journal, an empty in-memory journal by default. To simulate a restart, build another
   * layer on the same journal.
   */
  readonly journal?: Layer.Layer<AttemptJournal, E, R>;
}

/**
 * Provides `AttemptRuntime` as production routes it: the Pi parent's runtime on the durable
 * harness, and the event-driven coordinator on an in-memory attempt journal.
 */
export const routedRuntimeLayer = routerLayer.pipe(
  Layer.provide(Layer.mergeAll(attemptRuntimeLayer, CoordinatorRuntime.layer)),
  Layer.provide(WakeUp.rules),
  Layer.provide(memoryAttemptJournalLayer),
);

/**
 * Returns the routed Attempt runtime with stub children: a scripted Pi parent model on durable
 * storage, and the event-driven coordinator on an in-memory attempt journal.
 */
export function layer(
  options: DurableTestingOptions,
): Layer.Layer<AttemptRuntime | DurableHarness | ChildBackend | StubChildren, DurableHarnessError>;
/**
 * Returns the event-driven coordinator as `AttemptRuntime`, deciding by its rules alone, with stub
 * children and the attempt journal of `options`.
 */
export function layer<E = never, R = never>(
  options?: CoordinatorTestingOptions<E, R>,
): Layer.Layer<AttemptRuntime | ChildBackend | StubChildren, E, R>;
export function layer<E, R>(
  options?: DurableTestingOptions | CoordinatorTestingOptions<E, R>,
): Layer.Layer<AttemptRuntime | ChildBackend | StubChildren, DurableHarnessError | E, R> {
  if (options !== undefined && "parent" in options) return parentLayer(options);
  return Layer.effect(AttemptRuntime, Effect.service(CoordinatorRuntime)).pipe(
    Layer.provide(CoordinatorRuntime.layer),
    Layer.provide(WakeUp.rules),
    Layer.provideMerge(stubChildBackendLayer),
    Layer.provide(options?.journal ?? memoryAttemptJournalLayer),
  );
}

const parentLayer = (options: DurableTestingOptions) =>
  routedRuntimeLayer.pipe(
    Layer.provideMerge(
      Layer.unwrap(
        Effect.sync(() =>
          durableHarnessLayer({
            ...fauxParent(options.parent, options.contextWindow),
            openStorage: Effect.tryPromise({
              try: () => openNodeSqliteStorage(options.database),
              catch: (cause) => durableError("open the durable storage", cause),
            }),
          }),
        ),
      ),
    ),
    Layer.provideMerge(stubChildBackendLayer),
  );

export interface StubParentContext {
  /**
   * The request passed to this `execute` call, which differs from the stored request on reattach.
   */
  readonly request: AttemptRequest;
  /** Records an outbound envelope with the task's next sequence number. */
  readonly emit: (payload: AttemptChannel.OutboundPayload) => Effect.Effect<void, AttemptFailure>;
  readonly session: ParentSession;
  /** Whether this call reattached a task started by a previous runtime. */
  readonly reattached: boolean;
}

/** The stub parent's work after `Started`, returning the final message or a full report. */
export type StubParent = (
  context: StubParentContext,
) => Effect.Effect<string | AttemptReport, AttemptFailure>;

type StubTaskState =
  | { readonly _tag: "live" }
  | {
      readonly _tag: "finished";
      readonly report: AttemptReport;
      result: Option.Option<StepCompletion>;
    }
  | { readonly _tag: "canceled" };

interface StubTask {
  readonly request: AttemptRequest;
  state: StubTaskState;
  outbound: number;
  inbound: number;
  settled: boolean;
}

/** Stub runtime storage that persists across runtime rebuilds, to simulate a restart. */
export class StubStorage {
  /** The stub tasks by Attempt ID, with their creating request and state. */
  readonly tasks = new Map<AttemptId, StubTask>();
  /** The time stored by `recordUnsupervised`, by Attempt ID. */
  readonly unsupervised = new Map<AttemptId, Duration.Duration>();
}

/** Completes immediately with `Completed: <task>`. */
export const completes: StubParent = ({ request }) =>
  Effect.succeed(`Completed: ${request.spec.task}`);

/** Waits `millis` milliseconds, then completes like `completes`. */
export const worksFor =
  (millis: number): StubParent =>
  (context) =>
    Effect.sleep(`${millis} millis`).pipe(Effect.andThen(completes(context)));

/**
 * Returns an in-memory `AttemptRuntime` over `storage` for tests that need no parent model. An
 * interrupted `execute` or a failing parent leaves the task live until it is canceled.
 */
export const stubAttemptRuntime = (storage: StubStorage, parent: StubParent = completes) =>
  Layer.effect(
    AttemptRuntime,
    Effect.sync(() => {
      const attached = new Map<
        AttemptId,
        {
          readonly io: AttemptChannel.Sink;
          readonly canceled: Deferred.Deferred<void>;
          started: boolean;
        }
      >();
      const early = new Map<AttemptId, ReadonlyArray<AttemptChannel.WorkerNotice>>();
      /** Deferreds that complete when an `execute` call relays the Attempt. */
      const relayed = new Map<AttemptId, Deferred.Deferred<void>>();
      const relayedFor = (attemptId: AttemptId) => {
        const kept = relayed.get(attemptId) ?? Deferred.makeUnsafe<void>();
        relayed.set(attemptId, kept);
        return kept;
      };
      const envelope = (task: StubTask, payload: AttemptChannel.OutboundPayload) =>
        Effect.map(DateTime.now, (sentAt) =>
          AttemptChannel.OutboundEnvelope.make({
            version: AttemptChannel.PROTOCOL_VERSION,
            attemptId: task.request.spec.attemptId,
            sequence: AttemptChannel.Sequence.make(++task.outbound),
            sentAt,
            payload,
          }),
        );

      const execute = (request: AttemptRequest, io: AttemptChannel.Sink) =>
        Effect.gen(function* () {
          const attemptId = request.spec.attemptId;
          const stored = storage.tasks.get(attemptId);
          if (stored?.state._tag === "finished") return stored.state.report;
          if (stored?.state._tag === "canceled")
            return yield* InfraFailure.make({
              message: `Attempt ${attemptId} has no live task`,
              cause: new Error(stored.state._tag),
            });
          const task: StubTask = stored ?? {
            request,
            state: { _tag: "live" },
            outbound: 0,
            inbound: 0,
            settled: false,
          };
          storage.tasks.set(attemptId, task);
          const canceled = yield* Deferred.make<void>();
          const active = { io, canceled, started: false };
          attached.set(attemptId, active);
          Deferred.doneUnsafe(relayedFor(attemptId), Effect.void);
          const session = ParentSession.make({
            id: AgentSessionId.make(`parent:${attemptId}`),
            agent: request.spec.agent.name,
            brain: request.spec.agent.brain,
          });
          const emit = (payload: AttemptChannel.OutboundPayload) =>
            Effect.flatMap(envelope(task, payload), (sent) => io.append("outbound", sent));
          const event = (event: AttemptChannel.SessionEvent["event"]) =>
            emit(AttemptChannel.SessionEvent.make({ event }));
          if (stored === undefined) {
            yield* emit(
              AttemptChannel.Started.make({
                parentModel: Option.orElseSome(request.spec.parentModel, () =>
                  ModelId.make("stub/parent"),
                ),
              }),
            );
            yield* event(SessionStarted.make({ session }));
            yield* event(TextOutput.make({ session, text: `Working on ${request.spec.task}` }));
          } else {
            yield* event(TextOutput.make({ session, text: "Resumed after a restart" }));
          }
          // Notices sent while the buffered ones are recorded are buffered too, so loop until none
          // is left.
          for (let kept = early.get(attemptId); kept !== undefined; kept = early.get(attemptId)) {
            early.delete(attemptId);
            for (const notice of kept) yield* emit(notice);
          }
          active.started = true;
          const finished = yield* parent({
            request,
            emit,
            session,
            reattached: stored !== undefined,
          }).pipe(
            Effect.raceFirst(
              Deferred.await(canceled).pipe(
                Effect.andThen(
                  Effect.fail(AgentFailure.make({ message: "The parent task was canceled" })),
                ),
              ),
            ),
          );
          const report = Schema.is(AttemptReport)(finished)
            ? finished
            : AttemptReport.make({ message: finished });
          yield* event(SessionFinished.make({ session }));
          yield* emit(
            AttemptChannel.Final.make({
              result: StepResult.make({ message: report.message, facts: [] }),
            }),
          );
          task.state = { _tag: "finished", report, result: Option.none() };
          return report;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const attemptId = request.spec.attemptId;
              attached.delete(attemptId);
              // Drop only a completed Deferred, so a later `attached` waits for the next `execute`
              // call and a pending one keeps waiting.
              const kept = relayed.get(attemptId);
              if (kept !== undefined && Deferred.isDoneUnsafe(kept)) relayed.delete(attemptId);
            }),
          ),
        );

      return AttemptRuntime.of({
        execute,
        isLive: (attemptId) =>
          Effect.sync(() => {
            const task = storage.tasks.get(attemptId);
            return task?.state._tag === "live" && !task.settled;
          }),
        settle: (attemptId) =>
          Effect.sync(() => {
            const task = storage.tasks.get(attemptId);
            if (task !== undefined) task.settled = true;
          }),
        finished: (attemptId) =>
          Effect.sync(() => {
            const state = storage.tasks.get(attemptId)?.state;
            if (state?._tag !== "finished") return Option.none<FinishedAttempt>();
            return Option.some(
              Option.match(state.result, {
                onNone: (): FinishedAttempt => ParentReported.make({ report: state.report }),
                onSome: (result) => ResultRecorded.make({ result }),
              }),
            );
          }),
        recordResult: (attemptId, result) =>
          Effect.sync(() => {
            const state = storage.tasks.get(attemptId)?.state;
            if (state?._tag === "finished") state.result = Option.some(result);
          }),
        recordUnsupervised: (attemptId, unsupervised) =>
          Effect.sync(() => {
            const kept = storage.unsupervised.get(attemptId) ?? Duration.zero;
            storage.unsupervised.set(attemptId, Duration.max(kept, unsupervised));
          }),
        unsupervised: (attemptId) =>
          Effect.sync(() => Option.fromNullishOr(storage.unsupervised.get(attemptId))),
        request: (attemptId) =>
          Effect.sync(() =>
            Option.map(Option.fromNullishOr(storage.tasks.get(attemptId)), ({ request }) =>
              StoredRequest.make({ spec: request.spec, worker: request.worker, cwd: request.cwd }),
            ),
          ),
        cancel: (attemptId) =>
          Effect.gen(function* () {
            const task = storage.tasks.get(attemptId);
            if (task === undefined || task.state._tag !== "live") return;
            task.state = { _tag: "canceled" };
            const active = attached.get(attemptId);
            if (active !== undefined) yield* Deferred.succeed(active.canceled, undefined);
          }),
        notify: (attemptId, notice) =>
          Effect.gen(function* () {
            const task = storage.tasks.get(attemptId);
            const active = attached.get(attemptId);
            if (task === undefined || active === undefined || !active.started) {
              early.set(attemptId, keepNotice(early.get(attemptId) ?? [], notice));
              return;
            }
            const noticeEnvelope = yield* envelope(task, notice);
            yield* active.io.append("outbound", noticeEnvelope);
          }).pipe(Effect.orDie),
        attached: (attemptId) => Effect.suspend(() => Deferred.await(relayedFor(attemptId))),
        intervene: (attemptId, intervention) =>
          Effect.gen(function* () {
            const task = storage.tasks.get(attemptId);
            const active = attached.get(attemptId);
            if (task === undefined || active === undefined)
              return yield* AgentFailure.make({ message: "This attempt has no live parent" });
            const inputSequence = AttemptChannel.Sequence.make(++task.inbound);
            yield* active.io.append(
              "inbound",
              AttemptChannel.InboundEnvelope.make({
                version: AttemptChannel.PROTOCOL_VERSION,
                attemptId,
                sequence: inputSequence,
                sentAt: yield* DateTime.now,
                target: intervention.target,
                operator: intervention.operator,
                payload: intervention.action,
              }),
            );
            const noticeEnvelope = yield* envelope(
              task,
              AttemptChannel.InterventionApplied.make({
                inputSequence,
                intervention,
                state: AttemptChannel.InterventionState.make({ held: false, paused: false }),
              }),
            );
            yield* active.io.append("outbound", noticeEnvelope);
          }),
      });
    }),
  );
