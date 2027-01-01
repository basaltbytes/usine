import {
  childContinuation,
  checkContinuationHome,
  type ContinuationPolicy,
} from "../continuation.ts";
import { type SessionSpec, type Start } from "../contract.ts";
import { parentFields, resolvedSession, startPrompt, startReference } from "../adapter.ts";
import { HarnessCatalog } from "../harness.ts";
import { apiKeys } from "../pool.ts";
import { piPreflight } from "./preflight.ts";
import { pi } from "./descriptor.ts";
import { type HarnessRuntime, openWithTools } from "../runtime.ts";
import { servePiTools } from "./tools.ts";
import type { HostToolSet } from "../tools.ts";
import { Harness, BrainSpec, type ModelId } from "@usine/core/agent/brain";
import type { BillingPool } from "@usine/core/agent/pool";
import {
  EndpointName,
  SessionStarted,
  SessionTokensUpdated,
  TokenCount,
  type UsdAmount,
} from "@usine/core/agent/session";
import {
  Clock,
  Deferred,
  Effect,
  FiberSet,
  FileSystem,
  Layer,
  Match,
  Option,
  Queue,
  Stream,
} from "effect";

import {
  ChildBackend,
  AgentResultError,
  PoolUnavailableError,
  type RunningSession,
  SessionOperationError,
  UnknownModelError,
} from "../../runtime.ts";
import { type SessionChannel, sessionChannel, subscribePiSession } from "../session.ts";
import { checkWorkspaceSize } from "../supervisor/workspace.ts";
import {
  PI_OUTPUT_TOOL,
  type PiRejection,
  PiSdk,
  type PiSession,
  type PiSessionEvent,
  type PiSessionStorage,
  usePiStart,
} from "./sdk.ts";
import { failedPiTurn } from "./refusal.ts";
import type { PiHostCommand, PiHostOutput } from "./host-files.ts";
import { execHandle } from "../../child-host/exec.ts";
import { piMessageUsage } from "../usage.ts";
import { CompletionReply, type CompletionRequest, structuredCompletion } from "../completion.ts";
import { piPauseGate, piTurns } from "./turns.ts";
import { requiredPiPool, splitPiModel } from "./authentication.ts";

export {
  PiSdk,
  piSdkLive,
  type PiSession,
  type PiSessionEvent,
  type PiStartOptions,
  type PiSessionStorage,
} from "./sdk.ts";

const childError = (
  operation: SessionOperationError["operation"],
  spec: SessionSpec,
  message: string,
  cause: unknown,
) =>
  SessionOperationError.make({
    operation,
    sessionId: Option.some(spec.session.id),
    message,
    cause,
  });

/** Fails with the launch error of a model or credential that rules out `spec`'s brain. */
const rejected = Effect.fn("Pi.rejected")(function* (spec: SessionSpec, rejection: PiRejection) {
  if (rejection._tag === "UnknownModel") {
    yield* Effect.logError("Pi rejected an unknown model", { model: spec.session.brain.model });
    return yield* UnknownModelError.make({
      harness: Harness.make("pi"),
      model: spec.session.brain.model,
      message: `Pi has no model "${spec.session.brain.model}"`,
    });
  }
  const required = requiredPiPool(splitPiModel(rejection.model)?.provider ?? "");
  yield* Effect.logError(
    rejection._tag === "AuthenticationUnavailable"
      ? "Pi has no credential for its model"
      : "Pi model has unsupported OAuth authentication",
    { model: rejection.model, requiredPool: required },
  );
  return yield* PoolUnavailableError.make({
    harness: Harness.make("pi"),
    model: rejection.model,
    pool: required,
    message: `Pi model "${rejection.model}" requires a credential from the ${required} pool`,
  });
});

/** The billing pool, and for an API key the provider, that a Pi session or completion records. */
const resolvedPi = (spec: SessionSpec, model: ModelId, pool: BillingPool) =>
  resolvedSession(spec.session, {
    brain: BrainSpec.make({
      harness: Harness.make("pi"),
      model,
      options: spec.session.brain.options,
    }),
    pool: Option.some(pool),
    endpoint:
      pool === apiKeys.id
        ? Option.map(Option.fromUndefinedOr(splitPiModel(model)), ({ provider }) =>
            EndpointName.make(provider),
          )
        : Option.none(),
  });

const piCatalog = HarnessCatalog.make({ descriptors: [pi] });

/**
 * Runs Pi's file commands on `spec`'s exec shell host, in the session's working directory, with
 * the calling scope's services. Returns `None` for any other host: Pi's tools then run in this
 * process.
 */
const hostCommand = Effect.fn("PiRuntime.hostCommand")(function* (spec: SessionSpec) {
  const host = spec.host;
  if (host._tag !== "ExecShell") {
    if (spec.admitted.role.nativeTools === "read")
      return yield* AgentResultError.make({
        sessionId: Option.some(spec.session.id),
        message: "Pi's read-only tools require an exec-shell host runner",
      });
    return Option.none<PiHostCommand>();
  }
  const run = yield* FiberSet.makeRuntimePromise();
  const output = (command: string, args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* execHandle(
          host,
          { cwd: spec.cwd, command, args, environment: {} },
          {},
        );
        let bytes = 0;
        const bounded = <E>(stream: Stream.Stream<Uint8Array, E>) =>
          stream.pipe(
            Stream.mapEffect((chunk) => {
              bytes += chunk.byteLength;
              return bytes > 4 * 1024 ** 2
                ? Effect.fail(
                    AgentResultError.make({
                      sessionId: Option.some(spec.session.id),
                      message: "Pi's file command output exceeds 4 MiB",
                    }),
                  )
                : Effect.succeed(chunk);
            }),
          );
        const [stdout, stderr] = yield* Effect.all(
          [
            handle.stdout.pipe(bounded, Stream.runCollect),
            bounded(handle.stderr).pipe(Stream.decodeText(), Stream.mkString),
          ],
          { concurrency: "unbounded" },
        );
        const exitCode = yield* handle.exitCode;
        return { stdout: Buffer.concat(stdout), stderr, exitCode } satisfies PiHostOutput;
      }),
    ).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Pi could not run a file command on the session's host", {
          sessionId: spec.session.id,
          host: host.destination,
          command,
          message: error.message,
        }),
      ),
    );
  yield* Effect.logInfo("Pi runs its file tools on the session's host", {
    sessionId: spec.session.id,
    host: host.destination,
    nativeTools: spec.admitted.role.nativeTools,
  });
  return Option.some<PiHostCommand>((command, args, signal) =>
    run(output(command, args), { signal }),
  );
});

/**
 * The Pi events that accompany a write to the session file: a message, the summary of a
 * compaction, and any other entry.
 */
const storageEvents: ReadonlySet<PiSessionEvent["type"]> = new Set([
  "message_end",
  "compaction_end",
  "entry_appended",
]);

/**
 * Fails the session of `channel` when an entry that Pi stores takes the files under `spec`'s
 * working directory past its `conversationSizeMib`. A turn can end before the check of its last
 * entry; the role that set the limit checks the files again after the turn.
 */
const limitSavedFiles = Effect.fn("PiRuntime.limitSavedFiles")(function* (
  fs: FileSystem.FileSystem,
  spec: SessionSpec,
  sdk: PiSession,
  channel: SessionChannel,
) {
  yield* Effect.annotateCurrentSpan({ sessionId: spec.session.id });
  if (Option.isNone(spec.conversationSizeMib)) return;
  const limitMib = spec.conversationSizeMib.value;
  yield* Effect.annotateCurrentSpan({ limitMib });
  // One waiting check covers every entry that Pi stores while another check runs.
  const stored = yield* Queue.sliding<void>(1);
  // Pi appends a message to its file right after its listeners see `message_end`, before it
  // yields, and any other entry before its event. So the fiber that takes the signal measures the
  // file with the entry.
  const unsubscribe = sdk.subscribe((event) => {
    if (storageEvents.has(event.type)) Queue.offerUnsafe(stored, undefined);
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  yield* Stream.fromQueue(stored).pipe(
    Stream.runForEach(() =>
      checkWorkspaceSize(fs, { conversation: spec.session.id, workspace: spec.cwd, limitMib }),
    ),
    Effect.catch(({ message }) =>
      channel.fail(AgentResultError.make({ sessionId: Option.some(spec.session.id), message })),
    ),
    Effect.forkScoped,
  );
});

const makePiSessions = Effect.gen(function* () {
  const sdk = yield* PiSdk;
  const fs = yield* FileSystem.FileSystem;

  const startSession = Effect.fn("PiRuntime.start")(
    function* (
      spec: SessionSpec,
      storage: PiSessionStorage,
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
      yield* Effect.logInfo(
        "Starting Pi child session",
        Match.valueTags(storage, {
          InMemory: () => ({ storage: "InMemory" }),
          Create: ({ directory }) => ({ storage: "Create", directory }),
          Resume: ({ directory, id }) => ({ storage: "Resume", directory, harnessSessionId: id }),
        }),
      );
      const gate = yield* piPauseGate;
      const served = yield* servePiTools(hostTools);
      const host = yield* hostCommand(spec);
      return yield* usePiStart(
        (signal) =>
          sdk.start({
            cwd: spec.cwd,
            storage,
            environment: Option.some(spec.environment),
            extensions: [gate.extension],
            nativeTools: spec.admitted.role.nativeTools,
            host,
            hostTools: served.definitions,
            model: spec.session.brain.model,
            signal,
            thinkingLevel: spec.session.brain.options.effort,
          }),
        (cause) => childError("launch", spec, "Pi child session failed to start", cause),
        (acquired) =>
          Effect.gen(function* () {
            const started = acquired.result;
            if (started._tag !== "Started") return yield* rejected(spec, started);
            yield* Effect.logInfo("Pi child session started", {
              sessionId: spec.session.id,
              model: started.model,
              pool: started.pool,
              tools: started.tools,
              ...Option.match(started.harnessSession, {
                onNone: () => ({}),
                onSome: (saved) => ({
                  harnessSessionId: saved.id,
                  cwd: saved.cwd,
                  home: saved.home,
                }),
              }),
              ...Option.match(spec.conversationSizeMib, {
                onNone: () => ({
                  savedFilesCheck: "skipped: the session has no conversation size limit",
                }),
                onSome: (conversationSizeMib) => ({
                  savedFilesCheck: "after each stored entry",
                  conversationSizeMib,
                }),
              }),
            });
            const session = resolvedPi(spec, started.model, started.pool);
            const channel = yield* sessionChannel({
              label: "Pi child session",
              sessionId: session.id,
            });
            if (Option.isSome(started.harnessSession))
              yield* policy.journal.started(started.harnessSession.value);
            yield* channel.emit(
              SessionStarted.make({ session, harnessSession: started.harnessSession }),
            );
            const subscription = yield* subscribePiSession(
              started.session,
              session,
              channel,
              policy.restored.usage,
              served.toolName,
            );
            yield* Effect.addFinalizer(() =>
              Effect.sync(subscription.unsubscribe).pipe(
                Effect.andThen(Effect.sync(acquired.dispose)),
              ),
            );
            yield* limitSavedFiles(fs, spec, started.session, channel);
            const controls = yield* piTurns({
              session,
              sdk: started.session,
              channel,
              gate,
              prompt: startPrompt(start),
              attachments: start.attachments,
              policy,
              lastText: subscription.lastText,
              maxBackgroundWaitMinutes: spec.maxBackgroundWaitMinutes,
              error: (operation, cause) =>
                childError(operation, spec, `Pi child ${operation} failed`, cause),
            });
            const running = {
              session,
              events: Stream.fromQueue(channel.events),
              ...controls,
              result: Deferred.await(channel.result),
            } satisfies RunningSession;
            return { running, active: false, recover: controls.recover };
          }),
      );
    },
    (effect, spec, storage) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logError("Pi child session failed to start", {
            sessionId: spec.session.id,
            storage: storage._tag,
            errorTag: error._tag,
            message: error.message,
          }),
        ),
      ),
  );
  const completeJson = Effect.fn("PiRuntime.complete")(function* ({
    spec,
    prompt,
    schema,
    spent,
  }: CompletionRequest) {
    yield* Effect.annotateCurrentSpan({
      agent: spec.session.agent,
      effort: spec.session.brain.options.effort,
      harness: spec.session.brain.harness,
      model: spec.session.brain.model,
      ...parentFields(spec.session),
      sessionId: spec.session.id,
    });
    yield* Effect.logInfo("Starting Pi structured completion");
    const sentAt = yield* Clock.currentTimeMillis;
    const result = yield* Effect.tryPromise({
      try: (signal) =>
        sdk.complete({
          model: spec.session.brain.model,
          thinkingLevel: spec.session.brain.options.effort,
          prompt,
          schema,
          sentAt,
          signal,
        }),
      catch: (cause) => childError("stream", spec, "Pi structured completion failed", cause),
    });
    if (result._tag !== "Completed") return yield* rejected(spec, result);
    const session = resolvedPi(spec, result.model, result.pool);
    const message = result.message;
    yield* spent(
      SessionTokensUpdated.make({
        session,
        ...Option.getOrElse(piMessageUsage(message), () => ({
          totalTokens: TokenCount.make(0),
          costUsd: Option.none<UsdAmount>(),
        })),
      }),
    );
    // Pi ends a request that the provider stopped as a refusal with an error.
    if (message.stopReason === "error" && message.rawStopReason === "refusal")
      return CompletionReply.Declined({
        message: message.errorMessage || "Pi's model declined to answer",
      });
    if (message.stopReason === "error" || message.stopReason === "aborted")
      return yield* yield* failedPiTurn(session.id, {
        errorMessage: message.errorMessage || `Pi's model request ended with ${message.stopReason}`,
        timestamp: message.timestamp,
      });
    const call = message.content.find(
      (content) => content.type === "toolCall" && content.name === PI_OUTPUT_TOOL,
    );
    if (call === undefined || call.type !== "toolCall")
      return CompletionReply.Missing({
        message: `Pi's model answered without calling ${PI_OUTPUT_TOOL}`,
      });
    if (call.argumentsError !== undefined)
      return CompletionReply.Missing({
        message: `Pi's model sent ${PI_OUTPUT_TOOL} arguments that aren't a JSON object`,
      });
    return CompletionReply.Value({ value: call.arguments });
  });
  const directory = (spec: SessionSpec) => `${spec.cwd}/.usine/pi/sessions`;
  const open = Effect.fn("PiRuntime.open")(function* (
    spec: SessionSpec,
    start: Start,
    policy: ContinuationPolicy,
    hostTools: HostToolSet,
  ) {
    yield* checkContinuationHome(
      spec,
      start,
      Option.some(directory(spec)),
      Option.some(directory(spec)),
    );
    return yield* startSession(
      spec,
      Option.match(startReference(start), {
        onNone: () => ({ _tag: "Create" as const, directory: directory(spec) }),
        onSome: (saved) => ({
          _tag: "Resume" as const,
          directory: directory(spec),
          id: saved.id,
        }),
      }),
      start,
      policy,
      hostTools,
    );
  });
  return {
    open: openWithTools(open),
    stop: (_spec: SessionSpec) => Effect.void,
    complete: structuredCompletion(completeJson),
  } satisfies Pick<HarnessRuntime, "open" | "stop" | "complete">;
});

/** Provides `ChildBackend` for local child sessions using API keys or a ChatGPT subscription. Requires `PiSdk` and `FileSystem`; remote hosts fail with `AgentResultError`. */
export const piChildLayer = Layer.effect(
  ChildBackend,
  Effect.map(makePiSessions, (sessions) => childContinuation(piCatalog, sessions)),
);

/** Combines preflight and scoped sessions, new or reopened from a saved conversation. */
export const piRuntime = Effect.gen(function* () {
  const sessions = yield* makePiSessions;
  const preflight = yield* piPreflight;
  return { id: pi.id, preflight, ...sessions } satisfies HarnessRuntime;
});
