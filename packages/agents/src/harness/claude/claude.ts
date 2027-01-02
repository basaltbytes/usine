import type { OperatorMessageId } from "@usine/core/attempt/channel";
import {
  childContinuation,
  checkContinuationHome,
  type ContinuationPolicy,
  environmentHome,
} from "../continuation.ts";
import { type SessionSpec, type Start } from "../contract.ts";
import {
  parentFields,
  resolvedSession,
  restoredOperatorTurn,
  startPrompt,
  startReference,
} from "../adapter.ts";
import { HarnessCatalog } from "../harness.ts";
import { claudeInspection } from "./inspect.ts";
import { claudePreflight } from "./preflight.ts";
import { claude, claudePlan } from "./descriptor.ts";
import { apiKeys } from "../pool.ts";
import { type HarnessRuntime, openWithTools } from "../runtime.ts";
import { serveClaudeTools } from "./tools.ts";
import type { HostToolSet } from "../tools.ts";
// SDK hooks, transactions, and async iterators require Promise callbacks.
// @effect-diagnostics asyncFunction:off
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { Harness } from "@usine/core/agent/brain";
import type { BillingPool } from "@usine/core/agent/pool";
import {
  HarnessSession,
  HarnessSessionId,
  ProviderAnswered,
  ProviderRecovered,
  ProviderRetries,
  ProviderRetrying,
  SessionStarted,
  SessionTokensUpdated,
} from "@usine/core/agent/session";
import {
  type Cause,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process";
import {
  type AgentCapacityError,
  AgentResultError,
  HostLoginLock,
  ChildBackend,
  type InterruptedTool,
  type RunningSession,
  SessionOperationError,
} from "../../runtime.ts";
import { isRemoteHost } from "../../child-host/child-host.ts";
import { stopChildProcess } from "../../child-host/process.ts";
import { sdkProcessSpawner } from "../../child-host/sdk.ts";
import { sessionRecovery } from "../recovery.ts";
import { sessionChannel } from "../session.ts";
import { sessionConversation } from "../conversation/conversation.ts";
import { claudeSessionMeter, claudeTokenMeter, logRestoredUsage } from "../usage.ts";
import { structuredCompletion } from "../completion.ts";
import { claudeCompletion } from "./completion.ts";
import { checkClaudeModel } from "./model.ts";
import { lacksClaudeConversation } from "./missing.ts";
import { launchOptions } from "./options.ts";
import { claudeProviderFailures } from "./provider.ts";
import {
  apiRetryMessage,
  backgroundWork,
  ClaudeApiRetry,
  ClaudeCompletionHeader,
  ClaudeResultMessage,
  claudeReceipts,
  decodeCompletionUpdate,
  decodeMessageReport,
  isModelAnswer,
  isTurnlessNotification,
  isTurnAnswer,
  loginCheck,
  sessionEventsFrom,
} from "./codec.ts";
import {
  AsyncInput,
  ClaudeSdk,
  claudeOutputCheckpoint,
  type ClaudeOutput,
  type ClaudeQuery,
  type ClaudeQueryOptions,
  type ClaudeToolServer,
  type ClaudeUserMessage,
  userMessage,
} from "./sdk.ts";
import { restoredMessages } from "./restored.ts";
import type { ClaudeLaunch, ClaudeState } from "./state.ts";
import type { UserTurnText } from "../user-turn.ts";

export {
  ClaudeSdk,
  claudeSdkLive,
  type ClaudeModelInfo,
  type ClaudeQuery,
  type ClaudeQueryOptions,
  type ClaudeTool,
  type ClaudeToolServer,
  type ClaudeUserMessage,
} from "./sdk.ts";

const operationError = (
  operation: SessionOperationError["operation"],
  spec: SessionSpec,
  message: string,
  cause: unknown,
): SessionOperationError =>
  SessionOperationError.make({
    operation,
    sessionId: Option.some(spec.session.id),
    message,
    cause,
  });

/**
 * The delays before each relaunch after a Claude process loses the login refresh lock; Claude's
 * error says to retry in a minute. If the last launch fails the same way, the parent gets the error
 * (#453).
 */
const LOGIN_RETRY_DELAYS: ReadonlyArray<Duration.Duration> = [
  Duration.seconds(15),
  Duration.seconds(30),
  Duration.seconds(60),
];

/**
 * The maximum time a launch keeps its Claude login lock while waiting for a message that decides
 * the login state. If no such message arrives, the launch continues as a started session.
 */
const LOGIN_WINDOW = Duration.seconds(60);

/** What one Claude Code launch serves and sends. */
interface LaunchInput {
  readonly tools: ReadonlyArray<ClaudeToolServer>;
  /** The user messages to send; with none, the launch waits for input. */
  readonly messages: ReadonlyArray<ClaudeUserMessage>;
  /** Records that the process owner acknowledged the first user message. */
  readonly prompted: Effect.Effect<void, SessionOperationError>;
  readonly transport?: "replace" | "resume" | undefined;
}

const makeClaudeSessions = Effect.gen(function* () {
  const sdk = yield* ClaudeSdk;
  const logins = yield* HostLoginLock;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;

  /**
   * Acquires the spec's Claude login lock in a fiber of the current scope and returns an effect
   * that releases it. The lock is also released after `LOGIN_WINDOW`, so a hung launch does not
   * block other Claude launches and preflights on that login.
   */
  const holdLogin = Effect.fn("ClaudeRuntime.holdLogin")(function* (spec: SessionSpec) {
    const fields = {
      sessionId: spec.session.id,
      worker: spec.worker,
      ...Option.match(spec.machine, { onNone: () => ({}), onSome: (machine) => ({ machine }) }),
    };
    yield* Effect.annotateCurrentSpan(fields);
    const held = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    yield* Deferred.succeed(held, undefined).pipe(
      Effect.andThen(Deferred.await(released)),
      Effect.timeoutOption(LOGIN_WINDOW),
      Effect.flatMap(
        Option.match({
          onSome: () => Effect.void,
          onNone: () =>
            Effect.logWarning(
              "Claude child showed no sign of its login in time; releasing its Claude login lock",
              fields,
            ),
        }),
      ),
      logins.withLock(Harness.make("claude"), spec.worker, spec.machine),
      Effect.forkScoped,
    );
    yield* Deferred.await(held);
    yield* Effect.logDebug("Holding the Claude login lock to launch the child", fields);
    // The caller releases the Claude login lock after launch.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return Deferred.succeed(released, undefined).pipe(Effect.asVoid);
  });

  /** Reads messages from `output` into `read` until one decides the login state. */
  const checkLogin = Effect.fn("ClaudeRuntime.checkLogin")(function* (
    output: Queue.Dequeue<ClaudeOutput, SessionOperationError | Cause.Done>,
    read: Array<ClaudeOutput>,
  ) {
    const tokens = claudeTokenMeter();
    let spentTokens = false;
    for (;;) {
      const next = yield* Effect.result(Queue.take(output));
      // The session reports a closed or failed output itself.
      if (Result.isFailure(next)) return "undecided" as const;
      read.push(next.success);
      const { message } = next.success;
      spentTokens ||= Option.exists(tokens.read(message), ({ totalTokens }) => totalTokens > 0);
      const check = loginCheck(message, spentTokens);
      if (check !== "waiting") return check;
    }
  });

  /**
   * Launches Claude Code once for `spec` and sends the launch's messages, keeping its Claude login
   * lock until the first messages decide the login state. With no messages, the launch waits for
   * input and skips the login check. Resources are added to the current scope.
   */
  const launchOnce = Effect.fn("ClaudeRuntime.launchOnce")(function* (
    spec: SessionSpec,
    options: ClaudeQueryOptions,
    { tools, messages, prompted: savePrompt, transport }: LaunchInput,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: spec.session.id, worker: spec.worker });
    const release = yield* holdLogin(spec);
    return yield* Effect.gen(function* () {
      const input = new AsyncInput();
      const prompted = yield* Ref.make(false);
      const recordPrompt = yield* Effect.cached(
        Ref.set(prompted, true).pipe(
          Effect.andThen(savePrompt),
          Effect.tap(() =>
            Effect.logDebug("The Claude process owner acknowledged the first user message", {
              sessionId: spec.session.id,
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              "Could not record the Claude prompt receipt; a restart sends the task again",
              { sessionId: spec.session.id, message: error.message },
            ),
          ),
        ),
      );
      const checkpoint = yield* claudeOutputCheckpoint(recordPrompt);
      const owner = yield* sdkProcessSpawner(
        {
          host: spec.host,
          cwd: spec.cwd,
          sessionId: Option.some(spec.session.id),
          environment: spec.environment,
        },
        {
          transport,
          readOutput: checkpoint.read,
          onInputAcknowledged: checkpoint.inputAcknowledged,
        },
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const query = sdk.open(input, { ...options, spawnClaudeCodeProcess: owner.spawn }, tools);
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);
      const output = yield* Queue.make<ClaudeOutput, SessionOperationError | Cause.Done>();
      yield* Effect.forkScoped(
        Stream.fromAsyncIterable(query, (cause) =>
          operationError("stream", spec, "Claude output stream failed", cause),
        ).pipe(
          Stream.catch((error) =>
            Stream.unwrap(owner.diagnose(error).pipe(Effect.map(Stream.fail))),
          ),
          Stream.mapEffect((message) => Effect.map(Ref.get(sent), (sent) => ({ message, sent }))),
          Stream.runIntoQueue(output),
        ),
      );
      // Finalizers run newest first, so this closes the query before the scope stops the output
      // reader. Stopping the reader waits for its pending read, and when Claude keeps a session
      // open after a failed turn, only closing the query ends that read.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          input.end();
          query.close();
        }),
      );
      const models = yield* Effect.tryPromise({
        try: () => query.supportedModels(),
        catch: (cause) => operationError("launch", spec, "Claude model discovery failed", cause),
      }).pipe(Effect.catch((error) => owner.diagnose(error).pipe(Effect.flatMap(Effect.fail))));
      yield* checkClaudeModel(models, spec.session.brain);
      const retained = yield* owner.retained;
      if (!retained) for (const message of messages) input.offer(message);
      else
        yield* Effect.logInfo("Reattached the running Claude session", {
          sessionId: spec.session.id,
        });
      const read: Array<ClaudeOutput> = [];
      const loginResult =
        messages.length === 0 || retained
          ? Option.none()
          : yield* checkLogin(output, read).pipe(Effect.timeoutOption(LOGIN_WINDOW));
      const login = Option.getOrElse(loginResult, () => "undecided" as const);
      yield* Effect.logDebug("Claude child's first messages settled its login check", {
        sessionId: spec.session.id,
        worker: spec.worker,
        login,
        messages: read.length,
      });
      return {
        input,
        query,
        read,
        output,
        sent,
        login,
        retained,
        prompted: Ref.get(prompted),
        acknowledge: (message: Schema.Json) =>
          checkpoint.handled(message).pipe(Effect.flatMap(owner.acknowledge)),
        covered: checkpoint.covered,
      } satisfies Omit<ClaudeLaunch, "scope">;
    }).pipe(Effect.ensuring(release));
  });

  /**
   * Launches Claude Code for `spec`, relaunching after each delay in `LOGIN_RETRY_DELAYS` while it
   * fails on the login refresh lock. Each launch has its own scope inside `scope`, closed before the
   * next or when the launch fails, so a failed launch's process and messages do not reach the
   * session. Returns the launch with its scope.
   */
  const launchWithRetries = Effect.fn("ClaudeRuntime.launchWithRetries")(function* (
    spec: SessionSpec,
    options: ClaudeQueryOptions,
    launch: LaunchInput,
    scope: Scope.Scope,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: spec.session.id, worker: spec.worker });
    let launchOptions = options;
    for (let retry = 0; ; retry += 1) {
      const launchScope = yield* Scope.fork(scope);
      const opened: ClaudeLaunch = {
        ...(yield* launchOnce(spec, launchOptions, launch).pipe(
          Scope.provide(launchScope),
          Effect.onError((cause) => Scope.close(launchScope, Exit.failCause(cause))),
        )),
        scope: launchScope,
      };
      if (opened.login !== "contended") {
        if (opened.login === "undecided")
          yield* Effect.logInfo("Claude child started without showing whether its login worked", {
            sessionId: spec.session.id,
            worker: spec.worker,
            messages: launch.messages.length,
          });
        return opened;
      }
      const delay = LOGIN_RETRY_DELAYS[retry];
      if (delay === undefined) {
        yield* Effect.logWarning(
          "Claude child still could not refresh its Claude login; returning the error to the parent",
          {
            sessionId: spec.session.id,
            ...parentFields(spec.session),
            worker: spec.worker,
            retries: retry,
          },
        );
        return opened;
      }
      yield* Scope.close(launchScope, Exit.void);
      const { sessionId, ...remaining } = launchOptions;
      if (sessionId !== undefined) launchOptions = { ...remaining, resume: sessionId };
      yield* Effect.logInfo("Claude child could not refresh its Claude login; launching it again", {
        sessionId: spec.session.id,
        ...parentFields(spec.session),
        worker: spec.worker,
        retry: retry + 1,
        maxRetries: LOGIN_RETRY_DELAYS.length,
        delay: Duration.format(delay),
      });
      yield* Effect.sleep(delay);
    }
  });

  /** A route without a gateway credential kind leaves the pool to Claude Code's own account. */
  const billingPool = (spec: SessionSpec, query: ClaudeQuery) =>
    Option.match(spec.admitted.pool, {
      onSome: (pool) => Effect.succeed(pool),
      onNone: () =>
        Effect.tryPromise({
          try: () => query.usesApiKey(),
          catch: (cause) =>
            operationError("launch", spec, "Claude account discovery failed", cause),
        }).pipe(Effect.map((apiKey): BillingPool => (apiKey ? apiKeys : claudePlan).id)),
    });

  const open = Effect.fn("ClaudeRuntime.open")(function* (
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
      worker: spec.worker,
    });
    yield* Effect.logInfo("Launching Claude child session", {
      usineTools: hostTools.tools.length,
      nativeTools: spec.admitted.role.nativeTools,
    });
    const { server, toolName } = yield* serveClaudeTools(hostTools);
    const context = yield* Effect.context<never>();
    const scope = yield* Effect.scope;
    /** The pause boundary that the hooks wait at, which the conversation supplies. */
    const boundary = yield* Deferred.make<Effect.Effect<void>>();
    const pauseAtBoundary: HookCallback = async (_input, _id, options) => {
      await Effect.runPromiseWith(context)(
        Effect.acquireUseRelease(
          boundary.pipe(Deferred.await, Effect.flatten, Effect.forkIn(scope)),
          Fiber.join,
          Fiber.interrupt,
        ),
        { signal: options.signal },
      );
      return {};
    };
    const { home, defaultHome } = environmentHome(spec.environment, "CLAUDE_CONFIG_DIR", ".claude");
    // Claude Code takes the conversation ID from its caller, so a new session gets one here.
    const reference = yield* Option.match(startReference(start), {
      onSome: Effect.succeed,
      onNone: () =>
        random
          .uuidV4()
          .pipe(
            Effect.map((id) =>
              HarnessSession.make({ id: HarnessSessionId.make(id), cwd: spec.cwd, home }),
            ),
          ),
    });
    const options = launchOptions(spec, start, reference.id, server, {
      hooks: [pauseAtBoundary],
      timeout: 86_400,
    });
    yield* checkContinuationHome(spec, start, home, defaultHome);
    yield* policy.journal.started(reference);
    // Login-lock retries finish before the session starts.
    const startsIdle = policy.restored.paused || Option.isSome(policy.restored.idle);
    // Claude names a message with a client UUID on each result that consumed it.
    const clientId = random.uuidV4();
    const prompts = startsIdle
      ? []
      : yield* Effect.forEach(Option.toArray(startPrompt(start)), (text) =>
          Effect.map(clientId, (uuid) => userMessage(text, uuid, start.attachments)),
        );
    const launched = yield* launchWithRetries(
      spec,
      options,
      {
        tools: server,
        messages: prompts,
        prompted: policy.journal.prompted,
        transport: start._tag === "StartResume" ? "resume" : undefined,
      },
      scope,
    );

    const pool = yield* billingPool(spec, launched.query);
    const session = resolvedSession(spec.session, {
      brain: spec.session.brain,
      pool: Option.some(pool),
      endpoint: spec.session.endpoint,
    });
    yield* Effect.logInfo("Claude billing pool verified", { sessionId: session.id, pool });
    const channel = yield* sessionChannel({
      label: "Claude child session",
      sessionId: session.id,
    });
    // A retained process that never acknowledged its task waits for input without a turn.
    const unprompted = launched.retained && !policy.restored.prompted;
    const startsBetweenTurns = launched.retained ? unprompted || startsIdle : prompts.length === 0;
    const state = yield* Ref.make<ClaudeState>({
      current: launched,
      taskSaved: start._tag === "StartResume" && !unprompted,
      betweenTurns: startsBetweenTurns,
      reportsSessionState: false,
      idle: startsBetweenTurns,
      reported: false,
      started: [],
      turn: Option.none(),
      retries: 0,
      retrying: false,
      answered: false,
      onUsageCredits: false,
    });
    channel.onTerminal(() => {
      Ref.getUnsafe(state).current.input.end();
    });
    yield* channel.emit(SessionStarted.make({ session, harnessSession: Option.some(reference) }));
    if (unprompted)
      yield* Effect.logWarning("The retained Claude process never received its task", {
        sessionId: session.id,
        harnessSessionId: reference.id,
      });
    // Claude queues input until a tool call returns or the turn ends. Between turns,
    // the input starts the next turn.
    const send = Effect.fn("ClaudeRuntime.send")(function* (
      message: UserTurnText,
      id?: OperatorMessageId,
    ) {
      yield* Effect.annotateCurrentSpan({ sessionId: session.id });
      const uuid = id ?? (yield* clientId);
      const { current, betweenTurns } = yield* Ref.get(state);
      const files = id === undefined ? start.attachments : [];
      yield* Effect.try({
        try: () => current.input.offer(userMessage(message, uuid, files)),
        catch: (cause) => operationError("steer", spec, "Can't send a message to Claude", cause),
      });
      yield* Ref.update(current.sent, (sent) => [...sent, uuid]);
      return betweenTurns ? ("next-turn" as const) : ("queued" as const);
    });
    /** The restored messages that an earlier usine process sent to the retained Claude process. */
    const submitted =
      launched.retained && !unprompted ? policy.restored.unread.map(({ id }) => id) : [];
    const conversation = yield* sessionConversation({
      session,
      channel,
      policy,
      submitted,
      decode: claudeReceipts,
      send: (message, _activity, id) => send(message, id),
      startOwnTurn: (message) => send(message),
      pause: Effect.void,
      beforeFinish: Effect.void,
      maxBackgroundWaitMinutes: spec.maxBackgroundWaitMinutes,
    });
    const splitRestored = yield* restoredMessages({
      sessionId: session.id,
      restored: submitted,
      unread: conversation.unread,
    });
    yield* Deferred.succeed(boundary, conversation.awaitUnpaused);
    const usage = claudeSessionMeter(
      Option.getOrUndefined(policy.restored.usage),
      launched.retained,
    );
    const reportRetry = Effect.fn("ClaudeRuntime.reportRetry")(function* (
      retry: typeof ClaudeApiRetry.Type,
    ) {
      yield* Effect.annotateCurrentSpan({ sessionId: session.id });
      const retries = yield* Ref.modify(state, (current) => [
        current.retries + 1,
        { ...current, retries: current.retries + 1, retrying: true },
      ]);
      const message = apiRetryMessage(retry);
      yield* Effect.logWarning("Claude child cannot reach its provider and will retry", {
        sessionId: session.id,
        retries,
        message,
        status: retry.error_status,
        error: retry.error,
      });
      yield* channel.emit(
        ProviderRetrying.make({
          session,
          message,
          retries: ProviderRetries.make(retries),
        }),
      );
    });
    const reportRecovery = Effect.fn("ClaudeRuntime.reportRecovery")(function* () {
      yield* Effect.annotateCurrentSpan({ sessionId: session.id });
      const { retries } = yield* Ref.getAndUpdate(state, (current) => ({
        ...current,
        retrying: false,
      }));
      yield* Effect.logInfo("Claude child reached its provider again", {
        sessionId: session.id,
        retries,
      });
      yield* channel.emit(
        ProviderRecovered.make({
          session,
          retries: ProviderRetries.make(retries),
        }),
      );
    });
    const reportAnswer = Effect.fn("ClaudeRuntime.reportAnswer")(function* () {
      yield* Effect.annotateCurrentSpan({ sessionId: session.id });
      yield* Ref.update(state, (current) => ({ ...current, answered: true }));
      yield* Effect.logInfo(
        "Claude child got its provider's first answer since the process started",
        {
          sessionId: session.id,
        },
      );
      yield* channel.emit(ProviderAnswered.make({ session }));
    });

    const provider = claudeProviderFailures(session);
    /**
     * Fails the session with `refusal` when a request ran on usage credits that the spec doesn't
     * allow. Closing the failed child ends its Claude Code process. With credits allowed, logs the
     * first such request.
     */
    const reportUsageCredits = Effect.fn("ClaudeRuntime.reportUsageCredits")(function* (
      refusal: AgentCapacityError,
    ) {
      yield* Effect.annotateCurrentSpan({ sessionId: session.id });
      const resetsAt = Option.getOrUndefined(Option.map(refusal.resetsAt, DateTime.formatIso));
      if (spec.allowUsageCredits) {
        const first = yield* Ref.modify(state, (current) => [
          !current.onUsageCredits,
          { ...current, onUsageCredits: true },
        ]);
        if (!first) return;
        yield* Effect.logInfo("Claude child runs on usage credits, which its spec allows", {
          sessionId: session.id,
          planResetsAt: resetsAt,
        });
        return;
      }
      if (yield* channel.isTerminal) return;
      yield* Effect.logWarning(
        "Claude child ran a request on usage credits, which its spec doesn't allow; stopping it",
        { sessionId: session.id, resetsAt },
      );
      yield* channel.fail(refusal);
    });

    const unanswered = AgentResultError.make({
      sessionId: Option.some(session.id),
      message: "The agent session ended without an answer",
    });

    /**
     * Settles the session with its last turn, unless input can still start another; see `settle`.
     * Returns whether it did.
     */
    const settleTurn = Effect.gen(function* () {
      const { turn } = yield* Ref.get(state);
      const settled = yield* conversation.settle(turn);
      if (settled) yield* Ref.update(state, (current) => ({ ...current, turn: Option.none() }));
      return settled;
    });

    /** Applies one message from Claude to the session. */
    const handle = ({ message, sent }: ClaudeOutput) =>
      Effect.gen(function* () {
        const before = yield* Ref.get(state);
        // A process that replaced the adopted one gets the restored messages from this process.
        const { confirmed, unconfirmed } = before.current.retained
          ? yield* splitRestored(message)
          : { confirmed: [], unconfirmed: [] };
        yield* conversation.observe({
          message,
          sent: [...confirmed, ...sent],
          unconfirmed,
          betweenTurns: before.betweenTurns,
        });
        const reported = yield* provider.read(message);
        if (Option.isSome(reported.rateLimits)) yield* channel.emit(reported.rateLimits.value);
        if (Option.isSome(reported.usageCredits))
          yield* reportUsageCredits(reported.usageCredits.value);
        else if (Option.isSome(reported.rejectedUntil))
          yield* Effect.logWarning("Claude reports that its usage limit rejects requests", {
            sessionId: session.id,
            resetsAt: DateTime.formatIso(reported.rejectedUntil.value),
          });
        if (Option.isSome(reported.retry)) return yield* reportRetry(reported.retry.value);
        const report = decodeMessageReport(message);
        if (Option.isSome(report)) {
          const { command_uuid: id, state: stage } = report.value;
          if (stage === "queued") return;
          const next = yield* Ref.updateAndGet(state, (current) => {
            const others = current.started.filter((other) => other !== id);
            return { ...current, started: stage === "started" ? [...others, id] : others };
          });
          if (stage === "started") return yield* conversation.messageStarted;
          // Claude can report no other idle state after it finishes with its last message.
          if (!next.idle || next.started.length > 0 || (yield* settleTurn)) return;
          // The last state that Claude reported is idle, so it can have lost its other input.
          if (next.reportsSessionState && !next.reported) yield* conversation.idleWithInput;
          return;
        }
        if (isTurnAnswer(message)) {
          yield* Ref.update(state, (current) => ({
            ...current,
            betweenTurns: false,
            idle: false,
            reported: false,
            // Until its result arrives, the turn has no answer.
            turn: unanswered.pipe(Result.fail, Option.some),
          }));
          yield* conversation.turnStarted;
        }
        if (isModelAnswer(message)) {
          const { retrying, answered } = yield* Ref.get(state);
          if (retrying) yield* reportRecovery();
          if (!answered) yield* reportAnswer();
        }
        if (Schema.is(ClaudeCompletionHeader)(message)) {
          const update = yield* decodeCompletionUpdate(message).pipe(
            Effect.mapError((cause) =>
              operationError("stream", spec, "Claude returned an invalid completion update", cause),
            ),
          );
          if (update.subtype === "background_tasks_changed") {
            yield* conversation.reportBackground(Option.some(backgroundWork(update)));
          } else {
            const idle = update.state === "idle";
            yield* Ref.update(state, (current) => ({
              ...current,
              reportsSessionState: true,
              idle,
              reported: !idle && (current.idle || current.reported),
              // An idle Claude runs none of the messages that it reported started.
              started: idle ? [] : current.started,
            }));
            // The SDK reports idle after the result flush and the background-notification loop.
            if (!idle) yield* conversation.turnReported;
            else if (!(yield* settleTurn)) yield* conversation.idleWithInput;
          }
          return;
        }
        const used = usage.read(message);
        if (Option.isSome(used)) {
          if (Option.isSome(used.value.restored))
            yield* logRestoredUsage(session.id, used.value.restored.value);
          yield* channel.emit(SessionTokensUpdated.make({ session, ...used.value.usage }));
        }
        const inFlight = yield* channel.toolsInFlight;
        const events = yield* sessionEventsFrom(message, session, inFlight, toolName);
        for (const event of events) yield* channel.emit(event);
        if (!Schema.is(ClaudeResultMessage)(message)) return;
        if (isTurnlessNotification(message)) {
          yield* Effect.logInfo(
            "Claude reported ended background work without a turn; the session goes on",
            { sessionId: session.id },
          );
          const { idle, started } = yield* Ref.updateAndGet(state, (current) => ({
            ...current,
            idle: current.idle || current.reported,
          }));
          // A started message can still get its turn, or completes and settles the session then.
          if (idle && started.length === 0) yield* settleTurn;
          return;
        }
        yield* conversation.turnStarted;
        yield* Ref.update(state, (current) => ({
          ...current,
          betweenTurns: true,
          // Older Claude Code versions on Workers do not send session-state messages.
          idle: !current.reportsSessionState || (current.idle && current.started.length === 0),
          reported: false,
          started: current.reportsSessionState ? current.started : [],
          turn: Option.none(),
          retries: 0,
          retrying: false,
        }));
        if (message.subtype !== "success" || message.result === undefined) {
          yield* channel.fail(provider.failedResult(message));
          return;
        }
        const refusal = provider.refusal(message);
        if (Option.isSome(refusal)) {
          yield* Effect.logWarning(
            "Claude turn ended on a provider capacity refusal or usage limit",
            {
              sessionId: session.id,
              apiErrorStatus: message.api_error_status,
              resetsAt: Option.getOrUndefined(
                Option.map(refusal.value.resetsAt, DateTime.formatIso),
              ),
            },
          );
          yield* channel.fail(refusal.value);
          return;
        }
        if (message.is_error === true)
          yield* Effect.logInfo(
            "Claude turn ended on an API error that is not a capacity refusal; its text is the session's answer",
            { sessionId: session.id, apiErrorStatus: message.api_error_status },
          );
        provider.clear();
        const answer = message.result.trim();
        const { idle } = yield* Ref.updateAndGet(state, (current) => ({
          ...current,
          turn: Option.some(answer === "" ? Result.fail(unanswered) : Result.succeed(answer)),
        }));
        if (message.queued_turn_count !== undefined && message.queued_turn_count > 0)
          yield* Effect.logInfo("Claude child has queued user turns", {
            sessionId: session.id,
            queuedTurns: message.queued_turn_count,
          });
        if (answer === "")
          yield* Effect.logWarning("Claude turn ended with an empty result", {
            sessionId: session.id,
            turns: message.num_turns,
            origin: message.origin?.kind,
          });
        // An empty result has nothing to wait for; an answer waits until Claude is idle.
        if (idle || answer === "") yield* settleTurn;
      });

    /**
     * Applies `launch`'s messages until its output ends. Returns the error that broke the output,
     * or `None` if the output closed.
     */
    const drain = (launch: ClaudeLaunch) =>
      Stream.concat(Stream.fromIterable(launch.read), Stream.fromQueue(launch.output)).pipe(
        Stream.map((received): Result.Result<ClaudeOutput, SessionOperationError> =>
          Result.succeed(received),
        ),
        Stream.catch((error): Stream.Stream<Result.Result<ClaudeOutput, SessionOperationError>> =>
          error.pipe(Result.fail, Stream.make),
        ),
        Stream.runFoldEffect(
          () => Option.none<SessionOperationError>(),
          (broken, next) =>
            Result.match(next, {
              onSuccess: (received) =>
                launch.covered.pipe(
                  Effect.flatMap((covered) =>
                    covered ? Effect.sync(() => usage.covered()) : Effect.void,
                  ),
                  Effect.andThen(handle(received)),
                  Effect.andThen(launch.acknowledge(received.message)),
                  Effect.as(broken),
                ),
              onFailure: (error) => Effect.succeedSome(error),
            }),
        ),
      );

    /** Releases the lost launch: closes its scope and starts the next process's turn state. */
    const release = Effect.gen(function* () {
      const { current: lost } = yield* Ref.get(state);
      const prompted = yield* lost.prompted;
      yield* Scope.close(lost.scope, Exit.void);
      yield* Ref.update(state, (current) => ({
        ...current,
        taskSaved: current.taskSaved || prompted,
        turn: Option.none(),
        reportsSessionState: false,
        reported: false,
        started: [],
        retries: 0,
        retrying: false,
        answered: false,
      }));
      yield* channel.emit(SessionTokensUpdated.make({ session, ...usage.restart() }));
      provider.clear();
    });

    /**
     * Launches a new process on the saved session after the remote one was lost. Succeeds with
     * whether the session has no saved task, which the new process then gets as a new session.
     */
    const resume = Effect.fn("ClaudeRuntime.resume")(function* () {
      yield* Effect.annotateCurrentSpan({ sessionId: session.id, worker: spec.worker });
      const empty = !(yield* Ref.get(state)).taskSaved;
      const { sessionId: _assignedId, resume: _resumedId, ...resumeOptions } = options;
      const relaunched = yield* launchWithRetries(
        spec,
        { ...resumeOptions, ...(empty ? { sessionId: reference.id } : { resume: reference.id }) },
        { tools: server, messages: [], prompted: policy.journal.prompted, transport: "replace" },
        scope,
      );
      // The new process runs no turn until recovery sends one.
      yield* Ref.update(state, (current) => ({
        ...current,
        current: relaunched,
        betweenTurns: true,
        idle: true,
      }));
      return empty;
    });

    const recovery = yield* sessionRecovery({
      sessionId: session.id,
      host: spec.host,
      channel,
      conversation,
      policy,
      read: Ref.get(state).pipe(
        Effect.flatMap(({ current }) => drain(current)),
        Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: Effect.fail })),
      ),
      release,
      reopen: resume(),
      history: Effect.succeed,
      send,
      fail: channel.fail,
      ended: operationError(
        "stream",
        spec,
        "Claude output closed without a result",
        new Error("unexpected end of output"),
      ),
      lost: "Remote Claude process stopped; resuming its saved session",
      recovered: "Resumed the Claude child's session",
      annotations: { harnessSessionId: reference.id },
    });
    yield* Effect.forkScoped(recovery.loop);
    // A message to an idle session starts a turn, so one that is unread beside an idle report can have
    // been lost before Claude got it. Claude skips a message whose UUID it already has.
    if (submitted.length > 0 && Option.isSome(policy.restored.idle) && !policy.restored.paused)
      for (const message of policy.restored.unread) {
        yield* Effect.logInfo(
          "Resending an operator message to the idle reattached Claude session",
          {
            sessionId: session.id,
            messageId: message.id,
          },
        );
        yield* send(restoredOperatorTurn(message), message.id);
      }

    const interrupt = Effect.logInfo("Interrupting Claude child session", {
      sessionId: session.id,
    }).pipe(
      Effect.andThen(Ref.get(state)),
      Effect.flatMap(({ current }) =>
        Effect.tryPromise({
          try: () => current.query.interrupt(),
          catch: (cause) => operationError("interrupt", spec, "Can't interrupt Claude", cause),
        }).pipe(Effect.andThen(Effect.sync(() => current.input.end()))),
      ),
      Effect.asVoid,
    );
    const running = {
      session,
      events: Stream.fromQueue(channel.events),
      interrupt,
      result: Deferred.await(channel.result),
      intervene: conversation.intervene,
    } satisfies RunningSession;
    return {
      running,
      active: launched.retained && !unprompted,
      recover: (tools: ReadonlyArray<InterruptedTool>) =>
        conversation.recover(tools, send, unprompted),
    };
  });
  const stop = Effect.fn("ClaudeRuntime.stop")(function* (spec: SessionSpec) {
    if (isRemoteHost(spec.host))
      yield* stopChildProcess({ ...spec, sessionId: Option.some(spec.session.id) }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
  });
  return {
    open: openWithTools(open),
    stop,
    // A completion serves no usine tools, so its launch gets no MCP server.
    complete: structuredCompletion(
      claudeCompletion(
        (spec, options, messages, scope) =>
          launchWithRetries(spec, options, { tools: [], messages, prompted: Effect.void }, scope),
        billingPool,
      ),
    ),
  } satisfies Pick<HarnessRuntime, "open" | "stop" | "complete">;
});

/** Provides `ChildBackend` with Claude Code for every delegated task. */
export const claudeChildLayer = Layer.effect(
  ChildBackend,
  Effect.map(makeClaudeSessions, (sessions) =>
    childContinuation(HarnessCatalog.make({ descriptors: [claude] }), sessions),
  ),
);

/** Combines preflight and scoped sessions for registration. */
export const claudeRuntime = Effect.gen(function* () {
  const sessions = yield* makeClaudeSessions;
  const preflight = yield* claudePreflight;
  const inspect = yield* claudeInspection;
  return {
    id: claude.id,
    preflight,
    inspect,
    lacksConversation: lacksClaudeConversation,
    ...sessions,
  } satisfies HarnessRuntime;
});
