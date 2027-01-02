import { BrainSpec, Harness } from "@usine/core/agent/brain";
import {
  type ContextUsage,
  EndpointName,
  HarnessSession,
  HarnessSessionId,
  ProviderAnswered,
  ReasoningOutput,
  SessionStarted,
  SessionTokensUpdated,
  TextOutput,
  type TokenBreakdown,
  TokenCount,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import type { OperatorMessageId } from "@usine/core/attempt/channel";
import {
  Array as Arr,
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberSet,
  Layer,
  Option,
  Predicate,
  Ref,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { isProcessLoss } from "../../child-host/loss.ts";
import { isRemoteHost } from "../../child-host/child-host.ts";
import { isOwnerUnreachable, OwnerTimedOut, STOP_TIMEOUT } from "../../child-host/process.ts";
import {
  type AgentSessionError,
  ChildBackend,
  ChildSessionLifecycle,
  HostLoginLock,
  type InterruptedTool,
  type RunningSession,
} from "../../runtime.ts";
import { parentFields, resolvedSession, startPrompt, startReference } from "../adapter.ts";
import { structuredCompletion } from "../completion.ts";
import {
  checkContinuationHome,
  childContinuation,
  type ContinuationPolicy,
  environmentHome,
} from "../continuation.ts";
import type { PromptAttachment, SessionSpec, Start } from "../contract.ts";
import { type MessageTaken, sessionConversation } from "../conversation/conversation.ts";
import { HarnessCatalog } from "../harness.ts";
import { apiKeys } from "../pool.ts";
import { Receipt } from "../receipts.ts";
import { sessionRecovery } from "../recovery.ts";
import { type HarnessRuntime, openWithTools } from "../runtime.ts";
import { sessionChannel } from "../session.ts";
import type { HostToolSet } from "../tools.ts";
import type { UserTurnText } from "../user-turn.ts";
import { withAntigravityHostLogin } from "./acp-server.ts";
import {
  AcpInitializeResult,
  AcpPromptResult,
  AcpSessionResult,
  AcpSessionUpdate,
  acpPromptBlocks,
  addBreakdowns,
  decodeNotification,
  decodeResponse,
  extractChunkText,
  extractContextUsage,
  extractToolContentText,
  extractUsage,
  failAntigravityTurn,
  lacksAntigravitySession,
  priceAntigravity,
} from "./codec.ts";
import {
  type AcpMcpServer,
  AntigravityAcpServer,
  type AntigravityClient,
  type AntigravityConnection,
  operationError,
  OWNER_READY_TIMEOUT,
} from "./connection.ts";
import { antigravityCompletion } from "./completion.ts";
import { ANTIGRAVITY_HOME, antigravity } from "./descriptor.ts";
import {
  configureAntigravitySession,
  isGeminiApiKeyRoute,
  resolveAntigravityPool,
} from "./model.ts";
import { antigravityPreflight } from "./preflight.ts";
import { serveAntigravityTools } from "./tools.ts";

export {
  AntigravityAcpServer,
  antigravityAcpServerLive,
  type AntigravityConnection,
} from "./acp-server.ts";

type TurnInput =
  | { readonly kind: "operator"; readonly message: UserTurnText; readonly id: OperatorMessageId }
  | { readonly kind: "own"; readonly message: UserTurnText };

interface AntigravityState {
  readonly connection: AntigravityConnection;
  readonly sessionId: string;
  readonly turnActive: boolean;
  readonly interrupting: boolean;
  readonly pending: ReadonlyArray<TurnInput>;
  readonly textBuffer: string;
  readonly lastText: Option.Option<string>;
  readonly activeTools: ReadonlyMap<string, string>;
  /** Restored tokens not backed by a `TokenBreakdown` (preserved across subsequent turns). */
  readonly baseUnbrokenTokens: number;
  readonly totalTokens: number;
  readonly breakdown: Option.Option<TokenBreakdown>;
  readonly longContext: Option.Option<TokenBreakdown>;
  readonly context: Option.Option<ContextUsage>;
  readonly answered: boolean;
  readonly prompted: boolean;
  readonly nextToolSeq: number;
}

const encodeUnknown = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const summarizeToolInput = (raw: Schema.Json | undefined): Effect.Effect<string> => {
  if (raw === undefined || raw === null) return Effect.succeed("");
  if (Predicate.isString(raw)) return Effect.succeed(raw);
  return encodeUnknown(raw).pipe(Effect.orElseSucceed(() => String(raw)));
};

const mcpServersJson = (servers: ReadonlyArray<AcpMcpServer>): ReadonlyArray<Schema.Json> =>
  servers.map((server) => ({
    name: server.name,
    type: server.type,
    url: server.url,
    headers: server.headers.map((header) => ({ name: header.name, value: header.value })),
  }));

const initializeAcp = Effect.fn("AntigravityRuntime.initialize")(function* (
  connection: AntigravityConnection,
  client: Pick<AntigravityClient, "sessionId" | "serverText">,
) {
  const response = yield* connection.request("launch", "initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
  });
  return yield* decodeResponse(
    AcpInitializeResult,
    "launch",
    client,
    "initialize response",
    response,
  );
});

/**
 * Runs a step of a reopen with a time limit that doubles after each timeout. It has no maximum, so
 * that a worker that is always slow answers within the limit in the end.
 */
const growingTimeout = Effect.fnUntraced(function* (
  step: "stop" | "connect",
  initial: Duration.Duration,
  fields: Readonly<Record<string, string>>,
) {
  const limit = yield* Ref.make(initial);
  return <A, R>(run: (timeout: Duration.Duration) => Effect.Effect<A, AgentSessionError, R>) =>
    Effect.gen(function* () {
      const timeout = yield* Ref.get(limit);
      return yield* run(timeout).pipe(
        Effect.tapErrorTag("SessionOperationError", ({ cause }) => {
          if (!Schema.is(OwnerTimedOut)(cause)) return Effect.void;
          const next = Duration.times(timeout, 2);
          return Ref.set(limit, next).pipe(
            Effect.andThen(
              Effect.logInfo("The worker didn't answer in time; allowing more time", {
                ...fields,
                step,
                timeout: Duration.format(timeout),
                nextTimeout: Duration.format(next),
              }),
            ),
          );
        }),
      );
    });
});

const makeAntigravitySessions = Effect.gen(function* () {
  const acpServer = yield* AntigravityAcpServer;
  const logins = yield* HostLoginLock;

  /**
   * Opens an ACP connection, initializes or resumes the session, and applies model/mode config.
   * A host-login session keeps the worker's login lock until the startup succeeds, or until its
   * connection closed after a failure or an interruption. The close tries to stop the process and
   * logs a failed stop. When usine shuts down, it detaches from a remote process instead, which
   * keeps running until its owner's lease expires. The worker has `readyTimeout` to connect usine to
   * the process.
   */
  const tryAcpSession = Effect.fn("AntigravityRuntime.tryAcpSession")(function* (
    spec: SessionSpec,
    client: AntigravityClient,
    resumeSessionId: Option.Option<string>,
    readyTimeout: Duration.Duration,
  ) {
    const hostLogin = !isGeminiApiKeyRoute(spec);
    const fields = {
      sessionId: spec.session.id,
      worker: spec.worker,
      ...Option.match(spec.machine, { onNone: () => ({}), onSome: (machine) => ({ machine }) }),
      hostLogin,
    };
    yield* Effect.annotateCurrentSpan(fields);
    const sessionScope = yield* Effect.scope;
    const connectionScope = yield* Scope.fork(sessionScope);
    const startup = Effect.gen(function* () {
      yield* Effect.logInfo("Starting the Antigravity ACP session", fields);
      const connection = yield* acpServer.open(client, readyTimeout);
      yield* initializeAcp(connection, client);
      const acpSession = yield* Option.match(resumeSessionId, {
        onNone: () =>
          connection
            .request("launch", "session/new", {
              cwd: spec.cwd,
              mcpServers: mcpServersJson(connection.mcpServers),
            })
            .pipe(
              Effect.flatMap((response) =>
                decodeResponse(
                  AcpSessionResult,
                  "launch",
                  client,
                  "session/new response",
                  response,
                ),
              ),
            ),
        onSome: (sessionId) =>
          connection
            .request("launch", "session/resume", {
              sessionId,
              cwd: spec.cwd,
              mcpServers: mcpServersJson(connection.mcpServers),
            })
            .pipe(
              Effect.flatMap((response) =>
                decodeResponse(
                  AcpSessionResult,
                  "launch",
                  client,
                  "session/resume response",
                  response,
                ),
              ),
            ),
      });
      const resolvedModel = yield* configureAntigravitySession(
        connection,
        acpSession,
        spec.session.brain,
        spec.admitted.role.nativeTools,
      ).pipe(Effect.annotateLogs({ sessionId: spec.session.id }));
      return { connection, acpSession, resolvedModel };
    }).pipe(
      Scope.provide(connectionScope),
      Effect.onError((cause) => Scope.close(connectionScope, Exit.failCause(cause))),
    );
    yield* Effect.logInfo(
      hostLogin
        ? "Waiting for the host login lock to start the Antigravity session"
        : "Antigravity session uses an API key; skipping the host login lock",
      fields,
    );
    return yield* (
      hostLogin ? logins.withLock(antigravity.id, spec.worker, spec.machine)(startup) : startup
    ).pipe(
      Effect.onExit((exit) =>
        Effect.logInfo("Antigravity session startup ended", {
          ...fields,
          outcome: Exit.match(exit, {
            onSuccess: () => "started",
            onFailure: (cause) => (Cause.hasInterruptsOnly(cause) ? "interrupted" : "failed"),
          }),
        }),
      ),
    );
  });

  /**
   * Starts an ACP session. A new session fails if usine can't reach the worker. A saved session,
   * whose work would be lost, tries again until the worker answers: after 1 second, then after twice
   * the last delay, up to 30 seconds. Each try first confirms that the lost process stopped, and then
   * takes and releases the login lock on its own. A stop or a connection that times out gets twice
   * the time on the next try.
   */
  const startAcpSession = Effect.fn("AntigravityRuntime.startAcpSession")(function* (
    spec: SessionSpec,
    client: AntigravityClient,
    resumeSessionId: Option.Option<string>,
  ) {
    const fields = { sessionId: spec.session.id, worker: spec.worker };
    yield* Effect.annotateCurrentSpan(fields);
    const lifecycle = yield* ChildSessionLifecycle.current;
    const start = (readyTimeout: Duration.Duration) =>
      tryAcpSession(spec, client, resumeSessionId, readyTimeout);
    if (Option.isNone(resumeSessionId)) return yield* start(OWNER_READY_TIMEOUT);
    const stopInTime = yield* growingTimeout("stop", STOP_TIMEOUT, fields);
    const connectInTime = yield* growingTimeout("connect", OWNER_READY_TIMEOUT, fields);
    const stopLost = stopInTime((timeout) => acpServer.stop(client, timeout));
    const reopen = connectInTime(start);
    return yield* (isRemoteHost(client.host) ? Effect.andThen(stopLost, reopen) : reopen).pipe(
      Effect.retry(($) =>
        $(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")])).pipe(
          Schedule.while(({ input }) =>
            input._tag === "SessionOperationError" && isOwnerUnreachable(input)
              ? Effect.map(lifecycle.isStopping, (stopping) => !stopping)
              : false,
          ),
          Schedule.tap(({ input, attempt, duration }) =>
            Effect.logWarning(
              "Could not reach the worker to reopen the Antigravity session; trying again",
              { ...fields, message: input.message, retry: attempt, delay: duration },
            ),
          ),
        ),
      ),
    );
  });

  const open = Effect.fn("AntigravityRuntime.open")(function* (
    spec: SessionSpec,
    start: Start,
    policy: ContinuationPolicy,
    hostTools: HostToolSet,
  ) {
    const prompt = startPrompt(start);
    yield* Effect.annotateCurrentSpan({
      agent: spec.session.agent,
      effort: spec.session.brain.options.effort,
      harness: spec.session.brain.harness,
      model: spec.session.brain.model,
      ...parentFields(spec.session),
      sessionId: spec.session.id,
    });
    yield* Effect.logInfo("Launching Antigravity child session", {
      usineTools: hostTools.tools.length,
    });
    const lifecycle = yield* ChildSessionLifecycle.current;
    const scope = yield* Effect.scope;
    const { home, defaultHome } = environmentHome(spec.environment, ANTIGRAVITY_HOME, ".gemini");
    // Validate continuation home before spawning or adopting any process on the worker.
    yield* checkContinuationHome(spec, start, home, defaultHome);
    const tools = yield* serveAntigravityTools(hostTools, spec.session.id);

    const launchTarget = isGeminiApiKeyRoute(spec)
      ? { host: spec.host, environment: spec.environment }
      : withAntigravityHostLogin(spec.host, spec.environment);
    const client: AntigravityClient = {
      cwd: spec.cwd,
      sessionId: Option.some(spec.session.id),
      environment: launchTarget.environment,
      host: launchTarget.host,
      protocolFrameMib: Option.getOrUndefined(spec.protocolFrameMib),
      mcpGroups: tools.mcpGroups,
      serveMcp: tools.serveMcp,
    };
    // ACP sessions persist on disk. A resume also starts a new process, so that the MCP bridge and the
    // ACP handshake don't hang on a retained process whose `ready` line already passed.
    const { connection, acpSession, resolvedModel } = yield* startAcpSession(
      spec,
      client,
      Option.map(startReference(start), ({ id }) => id),
    );
    const pool = resolveAntigravityPool(spec);
    const session = resolvedSession(spec.session, {
      brain: BrainSpec.make({
        harness: Harness.make("antigravity"),
        model: resolvedModel,
        options: spec.session.brain.options,
      }),
      pool: Option.some(pool),
      endpoint: pool === apiKeys.id ? Option.some(EndpointName.make("google")) : Option.none(),
    });
    const reference = HarnessSession.make({
      id: HarnessSessionId.make(acpSession.sessionId),
      cwd: spec.cwd,
      home,
    });
    yield* policy.journal.started(reference);

    const channel = yield* sessionChannel({ label: "Antigravity", sessionId: session.id });
    const turns = yield* FiberSet.make();
    const runTurn = (effect: Effect.Effect<void>) =>
      FiberSet.run(turns, effect).pipe(Effect.asVoid);
    const recordPrompted = yield* Effect.cached(policy.journal.prompted);

    const restoredUsage = policy.restored.usage;
    const restoredBreakdown = Option.flatMap(
      restoredUsage,
      (usage) => usage.breakdown ?? Option.none(),
    );
    const restoredTotal = Option.match(restoredUsage, {
      onNone: () => 0,
      onSome: (usage) => usage.totalTokens,
    });
    const state = yield* Ref.make<AntigravityState>({
      connection,
      sessionId: acpSession.sessionId,
      turnActive: false,
      interrupting: false,
      pending: [],
      textBuffer: "",
      lastText: Option.none(),
      activeTools: new Map(),
      baseUnbrokenTokens: Option.isNone(restoredBreakdown) ? restoredTotal : 0,
      totalTokens: restoredTotal,
      breakdown: restoredBreakdown,
      longContext: Option.flatMap(restoredUsage, (usage) => usage.longContext ?? Option.none()),
      context: Option.none(),
      answered: false,
      prompted: policy.restored.prompted,
      nextToolSeq: 0,
    });
    const attachments = yield* Ref.make<ReadonlyArray<PromptAttachment>>(start.attachments);
    const takeAttachments = Ref.getAndSet(attachments, []);
    const runsTools = channel.toolsInFlight.pipe(Effect.map((running) => running.length > 0));

    const reportModelOutput = Effect.gen(function* () {
      const first = yield* Ref.modify(state, (current) =>
        current.answered ? [false, current] : [true, { ...current, answered: true }],
      );
      if (first) yield* channel.emit(ProviderAnswered.make({ session }));
    });

    const cancelTurn = Effect.fn("AntigravityRuntime.cancelTurn")(function* () {
      if (yield* lifecycle.isStopping) return;
      const running = yield* Ref.modify(state, (current) =>
        current.turnActive && !current.interrupting
          ? [Option.some(current), { ...current, interrupting: true }]
          : [Option.none<AntigravityState>(), current],
      );
      if (Option.isNone(running)) return;
      yield* running.value.connection
        .notify("interrupt", "session/cancel", {
          sessionId: running.value.sessionId,
        })
        .pipe(
          Effect.onError(() =>
            Ref.update(state, (current) => ({ ...current, interrupting: false })),
          ),
        );
    });

    const drainNextPending = Effect.gen(function* () {
      const next = yield* Ref.modify(state, (current) => [
        Arr.head(current.pending),
        { ...current, pending: current.pending.slice(1) },
      ]);
      if (Option.isNone(next)) return false;
      yield* steer(next.value);
      if (next.value.kind === "operator") {
        yield* conversation.observe([
          Receipt.ById({ ids: [next.value.id], at: "now", opensTurn: true }),
        ]);
      }
      return true;
    });

    const handlePromptResponse = (response: Schema.Json): Effect.Effect<void, AgentSessionError> =>
      Effect.gen(function* () {
        // Wait for every `session/update` notification queued before the `session/prompt` reply
        // to finish `handleUpdate` before reading `textBuffer` and `context`.
        const { connection: activeConn } = yield* Ref.get(state);
        yield* activeConn.flushNotifications ?? Effect.yieldNow;
        const result = yield* decodeResponse(
          AcpPromptResult,
          "stream",
          client,
          "session/prompt response",
          response,
        );
        if (result.stopReason !== "cancelled") yield* reportModelOutput;
        const turnUsage = result._meta?.antigravity?.turnUsage ?? result.usage;
        if (turnUsage !== undefined) {
          const metered = extractUsage(turnUsage, resolvedModel);
          if (metered.totalTokens > 0 || Option.isSome(metered.breakdown)) {
            const nextUsage = yield* Ref.modify(state, (current) => {
              const breakdown = Option.match(metered.breakdown, {
                onNone: () => current.breakdown,
                onSome: (turnBreakdown) =>
                  Option.some(
                    Option.match(current.breakdown, {
                      onNone: () => turnBreakdown,
                      onSome: (prev) => addBreakdowns(prev, turnBreakdown),
                    }),
                  ),
              });
              const longContext = Option.match(metered.longContext, {
                onNone: () => current.longContext,
                onSome: (turnLong) =>
                  Option.some(
                    Option.match(current.longContext, {
                      onNone: () => turnLong,
                      onSome: (prev) => addBreakdowns(prev, turnLong),
                    }),
                  ),
              });
              const totalTokens = Option.match(breakdown, {
                onNone: () => current.totalTokens + metered.totalTokens,
                onSome: (b) => current.baseUnbrokenTokens + b.input + b.cacheWrite + b.output,
              });
              const costUsd = Option.flatMap(breakdown, (b) =>
                priceAntigravity(resolvedModel, b, longContext),
              );
              const snapshot = {
                totalTokens: TokenCount.make(totalTokens),
                breakdown,
                longContext,
                costUsd,
                context: current.context,
              };
              return [snapshot, { ...current, totalTokens, breakdown, longContext }];
            });
            yield* channel.emit(SessionTokensUpdated.make({ session, ...nextUsage }));
          }
        }
        const finished = yield* conversation.turnEnded(
          Ref.modify(state, (current) => {
            const answerText =
              current.textBuffer.trim().length > 0
                ? Option.some(current.textBuffer.trim())
                : current.lastText;
            return [
              {
                answerText,
                wasInterrupted: current.interrupting || result.stopReason === "cancelled",
                hasNewGuidance: current.pending.length > 0,
              },
              {
                ...current,
                turnActive: false,
                interrupting: false,
                textBuffer: "",
                lastText: answerText,
              },
            ];
          }).pipe(Effect.tap(() => channel.endToolsInFlight)),
        );
        if (finished.hasNewGuidance) {
          if (yield* drainNextPending) return;
        }
        if (finished.wasInterrupted && !(yield* conversation.isPaused)) {
          return yield* fail(
            failAntigravityTurn(
              session.id,
              resolvedModel,
              pool,
              "Antigravity child session was interrupted",
            ),
          );
        }
        yield* conversation.finish(
          Option.getOrElse(finished.answerText, () => "Antigravity turn paused"),
        );
      });

    const launchPrompt = (
      input: TurnInput,
      turnAttachments: ReadonlyArray<PromptAttachment>,
    ): Effect.Effect<void, AgentSessionError> =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        yield* Ref.update(state, (latest) => ({
          ...latest,
          turnActive: true,
          interrupting: false,
          textBuffer: "",
          prompted: true,
        }));
        yield* recordPrompted;
        const blocks = acpPromptBlocks(input.message, turnAttachments);
        const turnEffect = current.connection
          .request(
            "stream",
            "session/prompt",
            { sessionId: current.sessionId, prompt: blocks },
            { timeout: "none" },
          )
          .pipe(
            Effect.flatMap(handlePromptResponse),
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (isProcessLoss(error)) {
                  yield* recovery.report(error).pipe(Effect.catch((e) => fail(e)));
                  return;
                }
                const latest = yield* Ref.get(state);
                if (latest.interrupting) {
                  const hadGuidance = latest.pending.length > 0;
                  yield* conversation.turnEnded(
                    Ref.update(state, (s) => ({
                      ...s,
                      turnActive: false,
                      interrupting: false,
                    })).pipe(Effect.tap(() => channel.endToolsInFlight)),
                  );
                  if (hadGuidance && (yield* drainNextPending)) return;
                  if (yield* conversation.isPaused) {
                    yield* conversation.finish(
                      Option.getOrElse(latest.lastText, () => "Antigravity turn paused"),
                    );
                    return;
                  }
                }
                const mapped: AgentSessionError =
                  error._tag === "SessionOperationError"
                    ? failAntigravityTurn(
                        session.id,
                        resolvedModel,
                        pool,
                        error.message,
                        error.cause,
                      )
                    : error;
                yield* recovery.report(mapped).pipe(Effect.catch((e) => fail(e)));
              }),
            ),
            Effect.catch((error) => fail(error)),
            Scope.provide(scope),
          );
        yield* runTurn(turnEffect);
      });

    const submit: (input: TurnInput) => Effect.Effect<MessageTaken, AgentSessionError> = Effect.fn(
      "AntigravityRuntime.submit",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ sessionId: session.id });
      const current = yield* Ref.get(state);
      if (current.interrupting) {
        yield* Ref.update(state, (latest) => ({
          ...latest,
          pending: [...latest.pending, input],
        }));
        return "after-turn" as const;
      }
      const nextAttachments = input.kind === "own" ? yield* takeAttachments : [];
      if (!current.turnActive) {
        yield* launchPrompt(input, nextAttachments);
        return "read" as const;
      }
      // Antigravity ACP accepts a steered `session/prompt` during an active turn.
      const blocks = acpPromptBlocks(input.message, nextAttachments);
      const steerTurn = current.connection
        .request(
          "steer",
          "session/prompt",
          { sessionId: current.sessionId, prompt: blocks },
          { timeout: "none" },
        )
        .pipe(
          Effect.tap(() =>
            input.kind === "operator"
              ? conversation.observe([
                  Receipt.ById({ ids: [input.id], at: "now", opensTurn: false }),
                ])
              : Effect.void,
          ),
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("Steered Antigravity prompt failed", {
                sessionId: session.id,
                errorTag: error._tag,
                message: error.message,
              });
              if (isProcessLoss(error)) {
                yield* recovery.report(error).pipe(Effect.catch((e) => fail(e)));
              }
            }),
          ),
          Scope.provide(scope),
        );
      yield* runTurn(steerTurn);
      return "queued" as const;
    });

    const inputs = yield* Semaphore.make(1);
    const steer = (input: TurnInput) => inputs.withPermits(1)(submit(input));

    const conversation = yield* sessionConversation({
      session,
      channel,
      policy,
      decode: (receipts: ReadonlyArray<Receipt>) => receipts,
      send: (message, _activity, id) => steer({ kind: "operator", message, id }),
      startOwnTurn: (message) => steer({ kind: "own", message }),
      pause: Effect.flatMap(runsTools, (running) => (running ? Effect.void : cancelTurn())),
      beforeFinish: Effect.flatMap(Ref.get(state), ({ connection: conn }) => conn.close),
      maxBackgroundWaitMinutes: spec.maxBackgroundWaitMinutes,
    });

    const fail = Effect.fn("AntigravityRuntime.fail")(function* (error: AgentSessionError) {
      if (yield* lifecycle.isStopping) return;
      // Record the terminal failure on `channel` before closing the connection so the
      // notification reader sees `channel.isTerminal` and doesn't race with an `ended` error.
      yield* channel.fail(error);
      const { connection: conn } = yield* Ref.get(state);
      yield* conn.close.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning(
            "Antigravity child cleanup failed while reporting its original failure",
            { cause, sessionId: session.id },
          ),
        ),
        Effect.ignore,
      );
    });

    const handleUpdate = (params: Schema.Json) =>
      Effect.gen(function* () {
        const decoded = yield* decodeNotification(
          AcpSessionUpdate,
          "session/update notification",
          session.id,
          params,
        );
        if (Option.isNone(decoded)) return;
        const { update } = decoded.value;
        switch (update.sessionUpdate) {
          case "agent_message_chunk": {
            const text = extractChunkText(update.content);
            if (text !== undefined && text.length > 0) {
              yield* reportModelOutput;
              yield* Ref.update(state, (current) => ({
                ...current,
                textBuffer: current.textBuffer + text,
              }));
              yield* channel.emit(TextOutput.make({ session, text }));
            }
            return;
          }
          case "agent_thought_chunk": {
            const text = extractChunkText(update.content);
            if (text !== undefined && text.length > 0) {
              yield* reportModelOutput;
              yield* channel.emit(ReasoningOutput.make({ session, text }));
            }
            return;
          }
          case "tool_call": {
            yield* reportModelOutput;
            const rawName = update.title ?? update.kind ?? "tool";
            const canonicalName = tools.resolveToolName(rawName, update.rawInput);
            const callId = yield* Ref.modify(state, (current) => {
              const seq = current.nextToolSeq + 1;
              const id = update.toolCallId ?? `tool-${seq}`;
              const next = new Map(current.activeTools);
              next.set(id, canonicalName);
              return [id, { ...current, activeTools: next, nextToolSeq: seq }];
            });
            const input = yield* summarizeToolInput(update.rawInput);
            yield* channel.emit(
              ToolStarted.make({
                session,
                callId,
                tool: canonicalName,
                input,
              }),
            );
            return;
          }
          case "tool_call_update": {
            const callId = update.toolCallId;
            if (callId === undefined) return;
            if (update.status === "completed" || update.status === "failed") {
              const name = yield* Ref.modify(state, (current) => {
                const found = current.activeTools.get(callId);
                const next = new Map(current.activeTools);
                next.delete(callId);
                return [
                  found ?? tools.resolveToolName(update.title ?? "tool", update.rawInput),
                  { ...current, activeTools: next },
                ];
              });
              const output =
                update.rawOutput !== undefined
                  ? yield* summarizeToolInput(update.rawOutput)
                  : (extractToolContentText(update.content) ?? "");
              yield* channel.emit(
                ToolFinished.make({
                  session,
                  callId,
                  tool: name,
                  isError: update.status === "failed",
                  output,
                }),
              );
              const [paused, running] = yield* Effect.all([conversation.isPaused, runsTools]);
              if (paused && !running) yield* cancelTurn();
            }
            return;
          }
          case "usage_update": {
            const context = extractContextUsage(update.used, update.size);
            if (Option.isSome(context)) {
              yield* Ref.update(state, (current) => ({ ...current, context }));
            }
            return;
          }
        }
      });

    const readNotifications = Effect.gen(function* () {
      const { connection: conn } = yield* Ref.get(state);
      yield* conn.notifications.pipe(
        Stream.runForEach(({ method, params }) =>
          method === "session/update" ? handleUpdate(params) : Effect.void,
        ),
      );
    });

    const recoverInput = (message: UserTurnText, id?: OperatorMessageId) =>
      steer(id === undefined ? { kind: "own", message } : { kind: "operator", message, id }).pipe(
        Effect.tap(() =>
          Effect.all([conversation.isPaused, runsTools]).pipe(
            Effect.flatMap(([paused, running]) =>
              paused && !running ? cancelTurn() : Effect.void,
            ),
          ),
        ),
      );

    const recovery = yield* sessionRecovery({
      sessionId: session.id,
      host: spec.host,
      channel,
      conversation,
      policy,
      read: readNotifications,
      release: Effect.flatMap(Ref.get(state), ({ connection: conn }) =>
        FiberSet.clear(turns).pipe(Effect.andThen(conn.close)),
      ),
      reopen: Effect.gen(function* () {
        const currentSessionId = (yield* Ref.get(state)).sessionId;
        const { connection: reopenedConn, acpSession: resumed } = yield* startAcpSession(
          spec,
          client,
          Option.some(currentSessionId),
        );
        yield* Ref.update(state, (current) => ({
          ...current,
          connection: reopenedConn,
          sessionId: resumed.sessionId,
          turnActive: false,
          interrupting: false,
          pending: [],
          textBuffer: "",
          activeTools: new Map(),
          answered: false,
        }));
        return resumed;
      }),
      history: () => Effect.succeed(false),
      send: recoverInput,
      fail,
      ended: operationError(
        "stream",
        client,
        "Antigravity notification stream ended without a session result",
        new Error("unexpected end of notifications"),
      ),
      lost: "Antigravity ACP server exited unexpectedly on the remote worker; reopening the session",
      recovered: "Reopened the Antigravity session after remote process loss",
      annotations: { harness: antigravity.id, model: resolvedModel },
    });

    yield* channel.emit(
      SessionStarted.make({
        session,
        prompt: Option.map(prompt, (text): string => text),
        harnessSession: Option.some(reference),
      }),
    );

    yield* Effect.forkScoped(recovery.loop);

    if (!policy.restored.paused && Option.isNone(policy.restored.idle) && Option.isSome(prompt)) {
      yield* conversation
        .sendOwn(prompt.value, (message) => steer({ kind: "own", message }))
        .pipe(Effect.catch(recovery.report));
    }

    const running: RunningSession = {
      session,
      events: Stream.fromQueue(channel.events),
      interrupt: cancelTurn(),
      result: Deferred.await(channel.result),
      intervene: conversation.intervene,
    };

    return {
      running,
      active: false,
      recover: (interruptedTools: ReadonlyArray<InterruptedTool>) =>
        Ref.get(state).pipe(
          Effect.flatMap(({ prompted }) =>
            conversation.recover(interruptedTools, recoverInput, !prompted),
          ),
        ),
    };
  });

  const stop = Effect.fn("AntigravityRuntime.stop")(function* (spec: SessionSpec) {
    yield* acpServer.stop({
      cwd: spec.cwd,
      sessionId: Option.some(spec.session.id),
      environment: spec.environment,
      host: spec.host,
    });
  });

  return {
    open: openWithTools(open),
    stop,
    complete: structuredCompletion(antigravityCompletion(acpServer)),
  } satisfies Pick<HarnessRuntime, "open" | "stop" | "complete">;
});

/** The `HarnessRuntime` for Antigravity (`agy acp` + headless `agy -p` completions). */
export const antigravityRuntime = Effect.gen(function* () {
  const sessions = yield* makeAntigravitySessions;
  const preflight = yield* antigravityPreflight;
  return {
    id: antigravity.id,
    ...sessions,
    preflight,
    lacksConversation: lacksAntigravitySession,
  } satisfies HarnessRuntime;
});

const antigravityCatalog = HarnessCatalog.make({ descriptors: [antigravity] });

/** ChildBackend layer running only Antigravity sessions (used by tests and standalone setups). */
export const antigravityChildLayer = Layer.effect(
  ChildBackend,
  Effect.map(makeAntigravitySessions, (sessions) =>
    childContinuation(antigravityCatalog, sessions),
  ),
);
