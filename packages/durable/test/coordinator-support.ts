import {
  type AgentSessionError,
  ChildBackend,
  type ChildRequest,
  ChildSessionJournal,
  type SessionOperationError,
} from "@usine/agents/runtime";
import {
  type AgentSessionEvent,
  type AgentSessionId,
  HarnessSession,
  HarnessSessionId,
  SessionStarted,
  ToolStarted,
} from "@usine/core/agent/session";
import type { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { Context, Deferred, Effect, Exit, Layer, Option, Schema, Scope, Stream } from "effect";
import { type AttemptRequest, AttemptRuntime } from "../src/attempt-runtime.ts";
import { AttemptJournal } from "../src/coordinator/journal.ts";
import { layer as coordinatorLayer } from "../src/coordinator/runtime.ts";
import { WakeUp } from "../src/coordinator/wake-up.ts";
import { type StubChild, stubChildBackendLayer, StubChildren } from "../src/testing.ts";
import { attemptRequest, type recordingSink, sqliteJournal, trace } from "./support.ts";

/** A request for an Attempt that may start `maxChildren` children. */
export const coordinated = (attemptId: string, maxChildren = 3) =>
  attemptRequest(attemptId, maxChildren);

/** Interrupts, as a process stop does, each transition whose event has tag `tag`. */
export const interruptingTransition = (tag: string) => (journal: Layer.Layer<AttemptJournal>) =>
  Layer.effect(
    AttemptJournal,
    Effect.gen(function* () {
      const inner = yield* AttemptJournal;
      const isTagged = Schema.is(Schema.Struct({ _tag: Schema.Literal(tag) }));
      return AttemptJournal.of({
        ...inner,
        transition: (attemptId, expected, step) =>
          isTagged(step.event) ? Effect.interrupt : inner.transition(attemptId, expected, step),
      });
    }),
  ).pipe(Layer.provide(journal));

/**
 * Holds the first `load` that finds the Attempt `Terminal` until `release` completes, after
 * completing `reached`. The coordinator makes that load after it delivered the terminal envelope
 * and before its `execute` call detaches.
 */
export const holdingTerminalLoad =
  (reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  (journal: Layer.Layer<AttemptJournal>) =>
    Layer.effect(
      AttemptJournal,
      Effect.gen(function* () {
        const inner = yield* AttemptJournal;
        let held = false;
        return AttemptJournal.of({
          ...inner,
          load: (attemptId) =>
            inner.load(attemptId).pipe(
              Effect.tap((snapshot) => {
                if (held || !Option.exists(snapshot, ({ status }) => status._tag === "Terminal"))
                  return Effect.void;
                held = true;
                return Deferred.succeed(reached, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                );
              }),
            ),
        });
      }),
    ).pipe(Layer.provide(journal));

/**
 * Holds the transition that finishes the Attempt, after completing `reached`, until `release`
 * completes. The coordinator holds the routing permit while it commits a transition.
 */
export const holdingFinish =
  (reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  (journal: Layer.Layer<AttemptJournal>) =>
    Layer.effect(
      AttemptJournal,
      Effect.gen(function* () {
        const inner = yield* AttemptJournal;
        return AttemptJournal.of({
          ...inner,
          transition: (attemptId, expected, step) =>
            (step.intents.some(({ _tag }) => _tag === "Finish")
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void
            ).pipe(Effect.andThen(inner.transition(attemptId, expected, step))),
        });
      }),
    ).pipe(Layer.provide(journal));

/**
 * A `WakeUp` that holds its handler for events tagged `tag`, after completing `reached`, until
 * `release` completes, and then lets the rules decide.
 */
export const holdingWakeUp = (
  tag: string,
  reached: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
) =>
  Layer.succeed(
    WakeUp,
    WakeUp.of({
      handle: (event) =>
        event._tag === tag
          ? Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(Option.none()),
            )
          : Effect.succeedNone,
    }),
  );

/** A coordinator runtime over the journal, waking `wakeUp`, whose children `backend` launches. */
export const coordinatorWith =
  (
    wakeUp: Layer.Layer<WakeUp>,
    backend: Layer.Layer<ChildBackend | StubChildren> = stubChildBackendLayer,
  ) =>
  (journal: Layer.Layer<AttemptJournal>) =>
    coordinatorLayer.pipe(
      Layer.provide(Layer.mergeAll(journal, wakeUp)),
      Layer.provideMerge(backend),
    );

export const coordinator = coordinatorWith(WakeUp.rules);

/** A coordinator deciding by its rules, whose children `backend` launches. */
export const coordinatorOver = (backend: Layer.Layer<ChildBackend | StubChildren>) =>
  coordinatorWith(WakeUp.rules, backend);

/**
 * Starts a runtime in its own scope, as one orchestrator process. `stop` closes the scope, which
 * interrupts its `execute` calls and children as a process stop does.
 */
export const orchestrator = (layer: Layer.Layer<AttemptRuntime | StubChildren>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(layer, scope);
    const attempts = Context.get(context, AttemptRuntime);
    return {
      attempts,
      nextChild: Context.get(context, StubChildren).next,
      /** Forks `execute` in the process's scope. */
      execute: (request: AttemptRequest, io: AttemptChannel.Sink) =>
        Effect.forkIn(attempts.execute(request, io), scope),
      stop: Scope.close(scope, Exit.void),
    };
  });

/** Waits until `check` holds. */
export const until = (check: () => boolean): Effect.Effect<void> =>
  Effect.suspend(() =>
    check() ? Effect.void : Effect.sleep("10 millis").pipe(Effect.andThen(until(check))),
  );

/** Reads the Attempt's journal through a separate connection. */
export const stored = (database: string, attemptId: AttemptId) =>
  Effect.flatMap(Effect.service(AttemptJournal), (journal) => journal.load(attemptId)).pipe(
    Effect.provide(sqliteJournal(database)),
  );

const input = (
  target: AttemptChannel.SessionTarget,
  action: AttemptChannel.OperatorAction,
  operator = "octocat",
) => AttemptChannel.Intervention.make({ operator, target, action });

export const toParent = (action: AttemptChannel.OperatorAction, operator?: string) =>
  input(AttemptChannel.ParentTarget.make(), action, operator);

export const toChild = (sessionId: AgentSessionId, action: AttemptChannel.OperatorAction) =>
  input(AttemptChannel.ChildTarget.make({ sessionId }), action);

/** The operator-input receipts among `envelopes`, in order. */
export const receipts = (envelopes: ReadonlyArray<AttemptChannel.OutboundEnvelope>) =>
  envelopes.flatMap(({ payload }) =>
    payload._tag === "InterventionApplied" || payload._tag === "InterventionRejected"
      ? [payload]
      : [],
  );

/** A receipt's input sequence, outcome, and state, for comparison. */
export const summary = (receipt: ReturnType<typeof receipts>[number]) =>
  receipt._tag === "InterventionApplied"
    ? {
        input: Number(receipt.inputSequence),
        applied: true,
        held: receipt.state.held,
        paused: receipt.state.paused,
        queued: receipt.state.queued,
        forwardedTo: Option.getOrUndefined(receipt.state.forwardedTo),
      }
    : { input: Number(receipt.inputSequence), applied: false, message: receipt.message };

/** The harness session that `saveSession` saves for `request`. */
export const nativeSession = (request: AttemptRequest) =>
  HarnessSession.make({ id: HarnessSessionId.make("native-1"), cwd: request.cwd });

/** Reads the queued input, uses a tool, and reports `message`, which then doesn't answer it. */
export const workAndReply = (child: StubChild, message: string) =>
  child.readQueued.pipe(
    Effect.andThen(
      child.emit(
        ToolStarted.make({ session: child.request.session, callId: "1", tool: "git", input: null }),
      ),
    ),
    Effect.andThen(child.reply(message)),
  );

/** Saves the child's harness session, as Claude and Codex children do, so a restart resumes it. */
export const saveSession = (child: StubChild, request: AttemptRequest) =>
  child.emit(
    SessionStarted.make({
      session: child.request.session,
      harnessSession: Option.some(nativeSession(request)),
    }),
  );

/** Waits until `recording` holds `count` started child sessions. */
export const sessionsStarted = (recording: ReturnType<typeof recordingSink>, count: number) =>
  until(
    () =>
      trace(recording.outbound()).filter((entry) => entry === "child.SessionStarted").length ===
      count,
  );

/** A stub backend whose children's `intervene` runs `after` once the child applied the input. */
export const afterApplying = (
  after: (
    applied: AttemptChannel.InterventionState,
    session: AgentSessionId,
    action: AttemptChannel.OperatorAction,
  ) => Effect.Effect<AttemptChannel.InterventionState, AgentSessionError>,
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const services = yield* Effect.context<ChildBackend | StubChildren>();
      const backend = Context.get(services, ChildBackend);
      return Context.add(services, ChildBackend, {
        ...backend,
        launch: (child) =>
          backend.launch(child).pipe(
            Effect.map((running) => ({
              ...running,
              intervene: (
                action: AttemptChannel.OperatorAction,
                onDelivery: Parameters<typeof running.intervene>[1],
              ) =>
                running
                  .intervene(action, onDelivery)
                  .pipe(Effect.flatMap((applied) => after(applied, running.session.id, action))),
            })),
          ),
      });
    }),
  ).pipe(Layer.provide(stubChildBackendLayer));

/** The children of `backend`, whose events with tag `tag` never reach the coordinator. */
export const withoutEvent =
  (tag: AgentSessionEvent["_tag"]) => (backend: Layer.Layer<ChildBackend | StubChildren>) =>
    Layer.effectContext(
      Effect.map(Effect.context<ChildBackend | StubChildren>(), (services) => {
        const inner = Context.get(services, ChildBackend);
        return Context.add(services, ChildBackend, {
          ...inner,
          launch: (child) =>
            Effect.map(inner.launch(child), (running) => ({
              ...running,
              events: Stream.filter(running.events, (event) => event._tag !== tag),
            })),
        });
      }),
    ).pipe(Layer.provide(backend));

/** Stub children whose launch runs `before` first, with the delegation's session journal. */
export const launchingAfter = (
  before: (
    child: ChildRequest,
    journal: ChildSessionJournal["Service"],
  ) => Effect.Effect<void, AgentSessionError>,
  stop: (child: ChildRequest) => Effect.Effect<void, SessionOperationError> = () => Effect.void,
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const services = yield* Effect.context<ChildBackend | StubChildren>();
      const backend = Context.get(services, ChildBackend);
      return Context.add(services, ChildBackend, {
        ...backend,
        launch: (child) =>
          Effect.gen(function* () {
            const journal = yield* ChildSessionJournal;
            yield* before(child, journal);
            return yield* backend.launch(child);
          }),
        stop: (child) => backend.stop(child).pipe(Effect.andThen(stop(child))),
      });
    }),
  ).pipe(Layer.provide(stubChildBackendLayer));
