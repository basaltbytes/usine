import {
  type AgentSession,
  HarnessSession,
  HarnessSessionId,
  type OperatorMessageId,
  SessionStarted,
} from "@usine/core/agent/session";
import {
  Deferred,
  Effect,
  Exit,
  FiberSet,
  Layer,
  Option,
  Ref,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import {
  AgentResultError,
  type AgentSessionError,
  ChildBackend,
  ChildSessionLifecycle,
  type InterruptedTool,
  type RunningSession,
  SessionOperationError,
} from "../../runtime.ts";
import {
  parentFields,
  resolvedSession,
  restoredOperatorTurn,
  startPrompt,
  startReference,
} from "../adapter.ts";
import { CompletionError, CompletionRefused, type SessionSpec, type Start } from "../contract.ts";
import {
  checkContinuationHome,
  childContinuation,
  type ContinuationPolicy,
} from "../continuation.ts";
import { type MessageTaken, sessionConversation } from "../conversation/conversation.ts";
import { HarnessCatalog } from "../harness.ts";
import { apiKeys } from "../pool.ts";
import { type HarnessRuntime, openWithTools } from "../runtime.ts";
import type { Receipt } from "../receipts.ts";
import { sessionRecovery } from "../recovery.ts";
import { failRequest } from "../refusal.ts";
import { sessionChannel } from "../session.ts";
import type { HostToolSet } from "../tools.ts";
import { type OpenCodeApi, openCodeApi, refusedContent } from "./api.ts";
import {
  ActiveSessions,
  decodeEvent,
  openCodeMessageId,
  openCodeReceipts,
  PostedInput,
  SessionInfo,
} from "./codec.ts";
import {
  sessionCredential,
  dataDirectory,
  serveConfig,
  serveEnvironment,
  sessionPermissions,
} from "./config.ts";
import { type OpenCodeContext, type OpenCodeState, type OperatorIds } from "./context.ts";
import { opencode } from "./descriptor.ts";
import { doneCheck } from "./done.ts";
import { openCodeEvents } from "./events.ts";
import { checkModel, modelChoice } from "./model.ts";
import { openCodePreflight } from "./preflight.ts";
import { type RestoredInput, restoredInput } from "./restored.ts";
import { type OpenCodeConnection, OpenCodeServer } from "./server.ts";
import {
  answered,
  continuationPosted,
  delivered,
  emptyPending,
  enqueued,
  Execution,
  failed,
  inputPosted,
  type InputsEnded,
  inputsDropped,
  interruptAnswered,
  type InterruptIntent,
  interruptRefused,
  lateInputsDropped,
  type Pending,
  requestInterrupt,
  restarted,
  trackInput,
} from "./state.ts";
import { type OpenCodeTools, serveOpenCodeTools } from "./tools.ts";
import { promptContent, type UserTurnText } from "../user-turn.ts";

export { openCodeServerLive } from "./server.ts";

const makeOpenCodeSessions = Effect.gen(function* () {
  const server = yield* OpenCodeServer;

  const open = Effect.fn("OpenCodeRuntime.open")(function* (
    spec: SessionSpec,
    start: Start,
    policy: ContinuationPolicy,
    hostTools: HostToolSet,
  ) {
    yield* Effect.annotateCurrentSpan({
      agent: spec.session.agent,
      effort: spec.session.brain.options.effort,
      harness: spec.session.brain.harness,
      model: spec.session.brain.model,
      ...parentFields(spec.session),
      sessionId: spec.session.id,
    });
    const sessionId = spec.session.id;
    yield* Effect.logInfo("Launching OpenCode child session", {
      resume: start._tag,
      hostTools: hostTools.tools.length,
    });
    const toolServer: Option.Option<OpenCodeTools> =
      hostTools.tools.length > 0
        ? yield* Effect.asSome(serveOpenCodeTools(hostTools, sessionId))
        : Option.none();
    /** Attaches the session's usine tools, if it has any, through `client` to session `root`. */
    const attachTools = (client: OpenCodeConnection, root: string) =>
      Option.match(toolServer, {
        onNone: () => Effect.void,
        onSome: (served) => served.attach(client, spec.cwd, root),
      });
    const lifecycle = yield* ChildSessionLifecycle.current;
    const reference = startReference(start);
    const data = Option.match(
      Option.flatMap(reference, ({ home }) => home),
      {
        onNone: () => dataDirectory(spec.environment, spec.cwd, sessionId),
        onSome: (home) => home,
      },
    );
    yield* checkContinuationHome(spec, start, Option.some(data), Option.some(data));
    const brain = spec.session.brain;
    const choice = yield* modelChoice(brain);
    const { route, baseUrl } = yield* sessionCredential(
      spec.environment,
      brain,
      choice,
      spec.admitted.context,
    );
    yield* Effect.annotateCurrentSpan({ provider: choice.provider.id, credentialRoute: route });
    yield* Effect.logInfo("OpenCode chose the model's provider and base URL", {
      sessionId,
      provider: choice.provider.id,
      slot: choice.provider.slot,
      credentialRoute: route,
      admittedRoute: spec.admitted.context.credential,
      baseUrlVariable: Option.getOrElse(baseUrl, () => "none"),
    });
    const config = yield* serveConfig({ choice, route, cwd: spec.cwd, baseUrl });
    const target = {
      host: spec.host,
      cwd: spec.cwd,
      environment: serveEnvironment(spec.environment, data, config),
      sessionId: Option.some(sessionId),
    };
    const connection = yield* server.open({
      ...target,
      transport: Option.isSome(reference) ? "resume" : undefined,
    });
    const api = openCodeApi(connection, Option.some(sessionId));
    const model = yield* checkModel(api, brain, choice, Option.some(spec.cwd));
    const info = yield* Option.match(reference, {
      onNone: () =>
        api
          .read(SessionInfo, "launch", "POST", "/api/session", {
            title: `usine ${spec.session.agent}`,
            location: { directory: spec.cwd },
            model,
            permissions: sessionPermissions(
              spec.admitted.role.nativeTools,
              Option.isSome(toolServer) ? "served" : "none",
            ).map((rule) => ({ ...rule })),
          })
          .pipe(
            Effect.catchTag("SessionOperationError", (error) =>
              failRequest(error, refusedContent(error)),
            ),
          ),
      onSome: (saved) =>
        api.read(SessionInfo, "launch", "GET", `/api/session/${encodeURIComponent(saved.id)}`),
    });
    const id = info.data.id;
    const sessionPath = `/api/session/${encodeURIComponent(id)}`;
    yield* api.setToolEnvironment("launch", id);
    yield* attachTools(connection, id);
    const session: AgentSession = resolvedSession(spec.session, {
      brain,
      // OpenCode bills only API keys; a gateway that hasn't reported its kind holds one too.
      pool: Option.some(Option.getOrElse(spec.admitted.pool, () => apiKeys.id)),
      endpoint: Option.none(),
    });
    const channel = yield* sessionChannel({ label: "OpenCode child session", sessionId });
    const harnessSession = HarnessSession.make({
      id: HarnessSessionId.make(id),
      cwd: spec.cwd,
      home: Option.some(data),
    });
    yield* policy.journal.started(harnessSession);
    yield* channel.emit(
      SessionStarted.make({ session, harnessSession: Option.some(harnessSession) }),
    );
    yield* Effect.logInfo("OpenCode child session saved", {
      sessionId,
      harnessSessionId: id,
      cwd: spec.cwd,
      home: data,
      retained: connection.retained,
      provider: choice.provider.id,
      model: model.id,
    });
    // A retained bridge may be in an execution, which then continues.
    const active = connection.retained
      ? yield* api
          .read(ActiveSessions, "launch", "GET", "/api/session/active")
          .pipe(Effect.map(({ data: running }) => Object.hasOwn(running, id)))
      : false;
    // A retained bridge kept what OpenCode delivered and queued, but events and posts may be lost.
    const restoredInputs: RestoredInput = connection.retained
      ? yield* restoredInput(api, id, sessionId, policy.restored.unread)
      : { delivered: [], queued: [], lost: policy.restored.unread };
    // `recover` sends lost messages to an idle session; a running one gets them at once, unless
    // it is paused: the conversation sends them before the operator's next message.
    const resent = active && !policy.restored.paused ? restoredInputs.lost : [];
    if (active && policy.restored.paused && restoredInputs.lost.length > 0)
      yield* Effect.logInfo(
        "The running session is paused; the operator's next message resends the messages that it never got",
        { sessionId, lost: restoredInputs.lost.length },
      );

    const operatorIds = yield* Ref.make<OperatorIds>(
      new Map(
        policy.restored.unread.map(({ id: messageId }) => [
          openCodeMessageId(sessionId, messageId),
          messageId,
        ]),
      ),
    );
    const state = yield* Ref.make<OpenCodeState>({
      connection,
      api,
      execution: active ? Execution.Running() : Execution.Idle(),
      executions: 0,
      cancellations: 0,
      pending: restoredInputs.queued.reduce(
        (pending, messageId) => enqueued(pending, openCodeMessageId(sessionId, messageId)),
        emptyPending,
      ),
      toolNames: new Map(),
      lastText: Option.none(),
      retries: 0,
      retrying: false,
      answered: false,
      usage: new Map(),
    });
    const current = Effect.map(Ref.get(state), ({ api: currentApi }) => currentApi);
    /** The work that runs outside the operation or event that started it. */
    const tasks = yield* FiberSet.make<void>();
    /** The session's scope, which owns a bridge that a recovery opens. */
    const scope = yield* Effect.scope;

    /**
     * Posts `message` to the session. OpenCode reads it at the running execution's next step
     * boundary, or starts an execution with it, and reports the read with
     * `session.inbox.delivered`. The input counts as unread from before the post until then.
     */
    const post: (
      message: UserTurnText,
      messageId: Option.Option<OperatorMessageId>,
    ) => Effect.Effect<MessageTaken, AgentSessionError> = Effect.fn("OpenCodeRuntime.post")(
      function* (message: UserTurnText, messageId: Option.Option<OperatorMessageId>) {
        yield* Effect.annotateCurrentSpan({ sessionId });
        const openCodeId = Option.map(messageId, (operator) =>
          openCodeMessageId(sessionId, operator),
        );
        if (Option.isSome(openCodeId) && Option.isSome(messageId))
          yield* Ref.update(operatorIds, (ids) =>
            new Map(ids).set(openCodeId.value, messageId.value),
          );
        const { key, late } = yield* Ref.modify(state, (latest) => {
          const [posted, pending] = trackInput(latest.pending, openCodeId);
          const [isLate, execution] = inputPosted(latest.execution, posted);
          return [
            { key: posted, late: isLate },
            { ...latest, pending, execution },
          ];
        });
        if (late)
          yield* Effect.logInfo("Posting a steer after the interrupt's answer", { sessionId });
        // An interrupted post drops its input too: OpenCode reports one that it got all the same.
        yield* (yield* current)
          .read(PostedInput, "steer", "POST", `${sessionPath}/prompt`, {
            ...Option.match(openCodeId, { onNone: () => ({}), onSome: (value) => ({ id: value }) }),
            text: promptContent(
              message,
              Option.isNone(messageId) ? start.attachments : [],
              () => false,
            )[0].text,
            delivery: "steer",
          })
          .pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                if (Exit.hasInterrupts(exit))
                  yield* Effect.logInfo(
                    "The post of an input was interrupted; dropping the input",
                    {
                      sessionId,
                    },
                  );
                yield* endInputs((pending) =>
                  Exit.isSuccess(exit)
                    ? answered(pending, key, exit.value.data.id)
                    : failed(pending, key),
                );
              }),
            ),
          );
        return "queued" as const;
      },
    );

    const inputs = yield* Semaphore.make(1);
    const steer = (
      message: UserTurnText,
      messageId?: OperatorMessageId,
    ): Effect.Effect<MessageTaken, AgentSessionError> =>
      inputs.withPermits(1)(post(message, Option.fromUndefinedOr(messageId)));

    const conversation = yield* sessionConversation({
      session,
      channel,
      policy,
      submitted: [
        ...restoredInputs.delivered,
        ...restoredInputs.queued,
        ...resent.map(({ id: messageId }) => messageId),
      ],
      retained: connection.retained,
      decode: (receipts: ReadonlyArray<Receipt>) => receipts,
      send: (message, _activity, messageId) => steer(message, messageId),
      startOwnTurn: (message) =>
        Ref.update(state, (latest): OpenCodeState => ({
          ...latest,
          execution: continuationPosted(latest.execution),
        })).pipe(Effect.andThen(steer(message)), Effect.as("next-turn" as const)),
      pause: Effect.suspend(() => pauseExecution),
      beforeFinish: Effect.flatMap(Ref.get(state), (latest) => latest.connection.close),
      maxBackgroundWaitMinutes: spec.maxBackgroundWaitMinutes,
    });

    const fail = Effect.fn("OpenCodeRuntime.fail")(function* (error: AgentSessionError) {
      if (yield* lifecycle.isStopping) return;
      yield* Effect.flatMap(Ref.get(state), (latest) => latest.connection.close);
      yield* channel.fail(error);
    });

    const context: OpenCodeContext = {
      sessionId,
      root: id,
      session,
      state,
      api: current,
      conversation,
      channel,
      tasks,
      fail,
      // `recovery` is made below, because its read runs the handlers that use this done check.
      report: (error) => Effect.suspend(() => recovery.report(error)).pipe(Scope.provide(scope)),
      toolName: Option.match(toolServer, {
        onNone: () => (name: string) => name,
        onSome: (served) => served.toolName,
      }),
    };
    const done = doneCheck(context);

    const superseded = Effect.logInfo("A successor execution superseded OpenCode's execution", {
      sessionId,
    });
    /** Returns the paused execution's answer. */
    const finishPaused = Effect.flatMap(Ref.get(state), ({ lastText }) =>
      conversation.finish(Option.getOrElse(lastText, () => "OpenCode session paused")),
    );

    /**
     * Ends the turn that `session.execution.interrupted` with `reason` interrupted. `intent` is the
     * runtime's interrupt, if it asked for one.
     */
    const endInterrupted: (
      reason: string,
      intent: Option.Option<InterruptIntent>,
    ) => Effect.Effect<void, AgentSessionError> = Effect.fn("OpenCodeRuntime.endInterrupted")(
      function* (reason: string, intent: Option.Option<InterruptIntent>) {
        yield* Effect.annotateCurrentSpan({
          sessionId,
          reason,
          intent: Option.getOrUndefined(intent),
        });
        if (reason === "superseded") return yield* superseded;
        if (!Option.contains(intent, "stop") && (yield* conversation.isPaused))
          return yield* finishPaused;
        if ((yield* lifecycle.isStopping) || (yield* conversation.isClosing))
          return yield* Effect.logInfo("OpenCode's execution stopped with its session", {
            sessionId,
            reason,
          });
        return yield* fail(
          AgentResultError.make({
            sessionId: Option.some(sessionId),
            message:
              reason === "user"
                ? "OpenCode child session was interrupted"
                : `OpenCode stopped the child session's execution (${reason})`,
          }),
        );
      },
    );

    /**
     * Ends the turn of the paused execution that ended with `reason` while its late inputs kept
     * the turn open, once OpenCode won't deliver them: the paused execution's answer ends the
     * turn, even though their steer resumed the conversation.
     */
    const endDeferred = Effect.fn("OpenCodeRuntime.endDeferred")(function* (reason: string) {
      yield* Effect.annotateCurrentSpan({ sessionId, reason });
      if (reason === "superseded") return yield* superseded;
      return yield* finishPaused;
    });

    /**
     * Applies `end`, which records an answered, failed, or cancelled input, and returns the answer
     * that waited for the inputs that OpenCode won't deliver. Goes back to the last answer if OpenCode
     * dropped all the input that replaces it, and ends a paused execution's turn that no late input
     * keeps open anymore.
     */
    const endInputs = (end: (pending: Pending) => InputsEnded): Effect.Effect<void> =>
      Effect.gen(function* () {
        const { reason, early, stopped } = yield* Ref.modify(state, (latest) => {
          const ended = end(latest.pending);
          const [stopped, idle] = inputsDropped(latest.execution, ended);
          const [ends, execution] = lateInputsDropped(idle, ended.dropped);
          return [
            { reason: ends, early: ended.early, stopped },
            { ...latest, execution, pending: ended.pending },
          ];
        });
        if (Option.isSome(early))
          yield* Effect.logInfo("OpenCode ended the input before it answered the input's post", {
            sessionId,
            end: early.value,
          });
        yield* done.answerIfDue;
        if (stopped) {
          yield* Effect.logInfo(
            "OpenCode won't deliver the input that starts the next execution; going back to the last answer",
            { sessionId },
          );
          // A failed post runs under the conversation's lock, which settling takes.
          yield* FiberSet.run(
            tasks,
            conversation.settle(Option.none()).pipe(Effect.asVoid, Effect.catch(fail)),
          );
        }
        if (Option.isNone(reason)) return;
        yield* Effect.logInfo(
          "OpenCode won't deliver the steer after the interrupt; the interrupted execution ends the turn",
          { sessionId },
        );
        // A failed post runs under the conversation's lock, which ending the turn takes.
        yield* FiberSet.run(tasks, endDeferred(reason.value).pipe(Effect.catch(fail)));
      });

    /** Asks OpenCode to interrupt the running execution for `intent`. */
    const interruptExecution = Effect.fn("OpenCodeRuntime.interrupt")(function* (
      intent: InterruptIntent,
    ) {
      yield* Effect.annotateCurrentSpan({ sessionId, intent });
      if (yield* lifecycle.isStopping) return;
      const { posting, execution } = yield* Ref.modify(state, (latest) => {
        const [shouldPost, next] = requestInterrupt(latest.execution, intent);
        return [
          { posting: shouldPost, execution: next },
          { ...latest, execution: next },
        ];
      });
      if (!posting)
        return yield* Effect.logInfo(
          execution._tag === "Interrupting"
            ? "OpenCode's execution is already being interrupted"
            : "No OpenCode execution runs to interrupt",
          { sessionId, execution: execution._tag },
        );
      yield* (yield* current).send("interrupt", "POST", `${sessionPath}/interrupt`).pipe(
        Effect.tapError(() =>
          Ref.update(state, (latest): OpenCodeState => ({
            ...latest,
            execution: interruptRefused(latest.execution),
          })),
        ),
      );
      yield* Ref.update(state, (latest): OpenCodeState => ({
        ...latest,
        execution: interruptAnswered(latest.execution),
      }));
    });
    /** Pauses the running execution; its `session.execution.interrupted` leaves the session idle. */
    const pauseExecution = interruptExecution("pause");
    /** Stops the running execution; its `session.execution.interrupted` ends the session. */
    const stopExecution = interruptExecution("stop");

    const handle = openCodeEvents(context, {
      done,
      operatorIds,
      endInputs,
      endInterrupted,
      pause: pauseExecution,
    });

    const consumeEvents = state.pipe(
      Ref.get,
      Effect.map((latest) => latest.connection.events),
      Stream.unwrap,
      Stream.runForEach((event) => {
        const decoded = decodeEvent(event);
        if (Option.isSome(decoded.event)) return handle(decoded.event.value);
        if (decoded.malformed)
          return Effect.logWarning("Skipping an OpenCode event with an unknown shape", {
            sessionId,
            type: event.type,
          });
        if (event.type.includes("delta")) return Effect.void;
        return Effect.logDebug("Skipping an OpenCode event", { sessionId, type: event.type });
      }),
    );

    /** Resends unread input and reconciles delivery events lost before the session reopened. */
    const recoverInput = Effect.fn("OpenCodeRuntime.recoverInput")(function* (
      message: UserTurnText,
      messageId?: OperatorMessageId,
    ) {
      yield* Effect.annotateCurrentSpan({ sessionId, messageId });
      const taken = yield* steer(message, messageId);
      if (messageId === undefined) return taken;
      const inputId = openCodeMessageId(sessionId, messageId);
      if (!(yield* (yield* current).messageDelivered(id, inputId))) {
        yield* Effect.logInfo(
          "OpenCode hasn't saved the resent operator message; it stays pending for its delivery event",
          { sessionId, messageId },
        );
        return taken;
      }
      yield* Ref.update(state, (latest): OpenCodeState => ({
        ...latest,
        pending: delivered(latest.pending, inputId, latest.execution),
      }));
      yield* Effect.logInfo("OpenCode already delivered the resent operator message", {
        sessionId,
        messageId,
      });
      return "read" as const;
    });

    /**
     * Returns whether the saved session holds no input through `api`, so that the recovery sends
     * the task instead of the continuation.
     */
    const savedEmpty = Effect.fn("OpenCodeRuntime.savedEmpty")(function* (api: OpenCodeApi) {
      yield* Effect.annotateCurrentSpan({ sessionId, harnessSessionId: id });
      const empty = !(yield* api.hasInput(id));
      if (empty)
        yield* Effect.logInfo("The reopened OpenCode session holds no task; recovery sends it", {
          sessionId,
          harnessSessionId: id,
        });
      return empty;
    });

    /**
     * Reopens the session on a new bridge after the remote bridge was lost. Succeeds with whether
     * the session holds no input.
     */
    const restart = Effect.fn("OpenCodeRuntime.restart")(function* () {
      yield* Effect.annotateCurrentSpan({ sessionId, harnessSessionId: id });
      const reopened = yield* server.open({ ...target, transport: "replace" });
      const reopenedApi = openCodeApi(reopened, Option.some(sessionId));
      yield* reopenedApi.read(SessionInfo, "launch", "GET", sessionPath);
      yield* reopenedApi.setToolEnvironment("launch", id);
      yield* attachTools(reopened, id);
      const empty = yield* savedEmpty(reopenedApi);
      yield* Ref.update(state, (latest): OpenCodeState => ({
        ...latest,
        connection: reopened,
        api: reopenedApi,
        execution: Execution.Idle(),
        pending: restarted(latest.pending),
        toolNames: new Map(),
        answered: false,
      }));
      return empty;
    });

    const recovery = yield* sessionRecovery({
      sessionId,
      host: spec.host,
      channel,
      conversation,
      policy,
      read: consumeEvents,
      release: Effect.void,
      reopen: restart(),
      history: Effect.succeed,
      send: recoverInput,
      fail,
      ended: SessionOperationError.make({
        operation: "stream",
        sessionId: Option.some(sessionId),
        message: "OpenCode's events ended without a result",
        cause: new Error("unexpected end of events"),
      }),
      lost: "The remote OpenCode bridge stopped; reopening its saved session",
      annotations: { harnessSessionId: id },
    });
    yield* Effect.forkScoped(recovery.loop);
    for (const messageId of restoredInputs.delivered)
      yield* conversation.observe(openCodeReceipts(messageId));
    for (const message of resent) {
      yield* Effect.logInfo("Resending an operator message that the running session never got", {
        sessionId,
        messageId: message.id,
      });
      yield* steer(restoredOperatorTurn(message), message.id);
    }

    const prompt = startPrompt(start);
    if (Option.isSome(prompt) && !policy.restored.paused && Option.isNone(policy.restored.idle)) {
      yield* conversation.sendOwn(prompt.value, (message) => steer(message));
      yield* policy.journal.prompted.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not record the OpenCode prompt receipt", {
            sessionId,
            message: error.message,
          }),
        ),
      );
    }

    const running = {
      session,
      events: Stream.fromQueue(channel.events),
      interrupt: stopExecution,
      result: Deferred.await(channel.result),
      intervene: conversation.intervene,
    } satisfies RunningSession;
    return {
      running,
      active,
      recover: (tools: ReadonlyArray<InterruptedTool>) =>
        Effect.flatMap(Effect.flatMap(current, savedEmpty), (empty) =>
          conversation.recover(tools, recoverInput, empty),
        ),
    };
  });

  const stop = Effect.fn("OpenCodeRuntime.stop")((spec: SessionSpec) =>
    server.stop({
      host: spec.host,
      cwd: spec.cwd,
      environment: spec.environment,
      sessionId: Option.some(spec.session.id),
    }),
  );

  const complete: HarnessRuntime["complete"] = (spec) =>
    Effect.fail(
      CompletionError.make({
        sessionId: spec.session.id,
        reason: CompletionRefused.make({
          sessionId: spec.session.id,
          message: "OpenCode can't constrain an answer to a JSON Schema",
        }),
        usage: Option.none(),
        message: "OpenCode can't constrain an answer to a JSON Schema",
      }),
    );

  return {
    open: openWithTools(open),
    stop,
    complete,
  } satisfies Pick<HarnessRuntime, "open" | "stop" | "complete">;
});

/** Provides `ChildBackend` for children on OpenCode. Requires `OpenCodeServer`. */
export const openCodeChildLayer = Layer.effect(
  ChildBackend,
  Effect.map(makeOpenCodeSessions, (sessions) =>
    childContinuation(HarnessCatalog.make({ descriptors: [opencode] }), sessions),
  ),
);

/** Combines preflight and scoped sessions for registration. */
export const openCodeRuntime = Effect.gen(function* () {
  const sessions = yield* makeOpenCodeSessions;
  const preflight = yield* openCodePreflight;
  return { id: opencode.id, preflight, ...sessions } satisfies HarnessRuntime;
});
