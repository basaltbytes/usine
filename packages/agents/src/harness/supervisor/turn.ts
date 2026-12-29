import { isAttachmentImage, StoredAttachment } from "@usine/core/conversation";
import { BrainSpec } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  type AgentSessionEvent,
  HarnessSession,
  RoleSession,
  SessionTokensUpdated,
  ToolFinished,
} from "@usine/core/agent/session";
import { Array as Arr, type Brand, Effect, Fiber, Option, Result, Schema, Stream } from "effect";
import type { Tool, Toolkit } from "effect/ai";
import {
  AgentResultError,
  AgentSessionError,
  ChildSessionJournal,
  RestartState,
} from "../../runtime.ts";
import { type ContinuationPolicy, continuationPolicy } from "../continuation.ts";
import { SessionSpec, StartPrompt, StartResume } from "../contract.ts";
import { Harnesses } from "../registry.ts";
import { admitSupervisor, supervisor, supervisorAgent } from "./role.ts";
import { attachmentPath, SupervisorSeat } from "./placement.ts";
import type { HostToolSet } from "../tools.ts";
import { taskTurn } from "../user-turn.ts";

export {
  type AnySupervisorPlacement,
  attachmentDirectory,
  attachmentPath,
  LinkedComputer,
  refusingPlacement,
  type RunSupervisorTurn,
  SeatRequest,
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorSeat,
  SupervisorSource,
  SupervisorUnavailable,
  supervisorUnavailable,
  type TurnPlacementService,
} from "./placement.ts";
export { checkWorkspaceSize } from "./workspace.ts";
export { type HostTool, type HostToolResult, type HostToolSet, hostToolSet } from "../tools.ts";
export {
  admitSupervisor,
  SupervisorPlacementKind,
  SupervisorRolePlacement,
  SupervisorTools,
} from "./role.ts";

/** One member message to a supervisor conversation. */
export class SupervisorTurn extends Schema.Class<
  SupervisorTurn,
  Brand.Brand<"@usine/agents/harness/supervisor/SupervisorTurn">
>("@usine/agents/SupervisorTurn")({
  /** The usine session ID of the conversation, the same on every turn. */
  session: AgentSessionId,
  brain: BrainSpec,
  seat: SupervisorSeat,
  /** The session that the previous turn saved, or `None` for the conversation's first turn. */
  saved: Schema.Option(HarnessSession),
  /**
   * The session's usage that the previous turn returned or failed with, which this turn's usage
   * continues, or `None` for the conversation's first turn.
   */
  usage: Schema.Option(SessionTokensUpdated),
  message: Schema.NonEmptyString,
  attachments: Schema.Array(StoredAttachment).pipe(
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
}) {}

/** A supervisor turn that returned no answer, with the usage that the session had spent. */
export class SupervisorTurnError extends Schema.TaggedError<
  SupervisorTurnError,
  Brand.Brand<"@usine/agents/harness/supervisor/SupervisorTurnError">
>("@usine/agents/SupervisorTurnError")("SupervisorTurnError", {
  sessionId: AgentSessionId,
  reason: AgentSessionError,
  /**
   * The session's cumulative usage when the turn failed: the turn's last report, or the turn's
   * starting usage when it reported none.
   */
  usage: Schema.Option(SessionTokensUpdated),
  /** The message of `reason`. */
  message: Schema.NonEmptyString,
}) {}

/**
 * The harness no longer has the session that a supervisor turn reopens, so the turn didn't run. It
 * can run again as a new session.
 */
export class SupervisorSessionMissing extends Schema.TaggedError<
  SupervisorSessionMissing,
  Brand.Brand<"@usine/agents/harness/supervisor/SupervisorSessionMissing">
>("@usine/agents/SupervisorSessionMissing")("SupervisorSessionMissing", {
  sessionId: AgentSessionId,
  message: Schema.NonEmptyString,
}) {}

/** The answer of a supervisor turn. */
export interface SupervisorAnswer {
  readonly message: string;
  /** The saved session that the conversation's next turn reopens. */
  readonly saved: HarnessSession;
  /**
   * The session's cumulative tokens and cost across the conversation's turns, reported as for any
   * session, with the brain that ran and the billing pool that paid; `None` when no turn reported
   * usage.
   */
  readonly usage: Option.Option<SessionTokensUpdated>;
}

/** What `runSupervisorTurn` returns. */
export interface SupervisorReply extends SupervisorAnswer {
  /** The turn's session events, in order. */
  readonly events: ReadonlyArray<AgentSessionEvent>;
}

/**
 * The continuation policy of a turn that reopens the saved session: reopening closes any tool
 * call that the previous turn left open and sends the member's message as the next turn.
 */
const nextTurnPolicy = (
  spec: SessionSpec,
  base: ContinuationPolicy,
  message: string,
): ContinuationPolicy => ({
  ...base,
  recover: Effect.fn("Supervisor.nextTurn")(function* (_state, tools, _unread, emit, send) {
    for (const tool of tools)
      yield* emit(
        ToolFinished.make({
          session: spec.session,
          ...tool,
          output: "The session was interrupted before this call returned",
          isError: true,
        }),
      );
    yield* Effect.logInfo("Sending the next supervisor turn to the reopened session", {
      sessionId: spec.session.id,
      interruptedTools: tools.length,
    });
    yield* send(taskTurn(message));
  }),
});

/** The last usage report among `events`. */
const lastUsage = (events: ReadonlyArray<AgentSessionEvent>) =>
  Arr.findLast(
    events,
    (event): event is SessionTokensUpdated => event._tag === "SessionTokensUpdated",
  );

/**
 * Runs one turn of a supervisor conversation through `Harnesses`: admits the brain as the
 * supervisor, opens a session that serves `tools` with the handlers of the calling context, or
 * reopens the saved session and sends the message, and returns the answer once the turn ends.
 * The turn's usage continues `turn.usage`. `observe` receives each session event as it arrives.
 * The session closes when the turn ends. Fails with `SupervisorSessionMissing` when the harness no
 * longer has the saved session.
 */
export const runSupervisorTurn = Effect.fn("Supervisor.turn")(function* <
  Tools extends Record<string, Tool.Any>,
>(
  turn: SupervisorTurn,
  tools: Toolkit.Toolkit<Tools> | HostToolSet,
  observe: (event: AgentSessionEvent) => Effect.Effect<void> = () => Effect.void,
) {
  const { brain, seat } = turn;
  const resume = Option.isSome(turn.saved);
  const events: Array<AgentSessionEvent> = [];
  const failed = (reason: AgentSessionError) =>
    SupervisorTurnError.make({
      sessionId: turn.session,
      reason,
      usage: Option.orElse(lastUsage(events), () => turn.usage),
      message: reason.message,
    });
  yield* Effect.annotateCurrentSpan({
    sessionId: turn.session,
    harness: brain.harness,
    model: brain.model,
    resume,
    tools: seat.tools,
  });
  const harnesses = yield* Harnesses;
  const { host } = seat;
  if (host._tag === "LinkedComputer")
    return yield* Effect.die(
      new Error(`Only the usine process on ${host.name} can run a session there`),
    );
  const admitted = admitSupervisor(
    harnesses.catalog,
    brain,
    seat.credential,
    seat.tools,
    seat.placement,
  );
  if (Result.isFailure(admitted)) {
    yield* Effect.logWarning("Supervisor brain refused", {
      sessionId: turn.session,
      harness: brain.harness,
      missing: admitted.failure.missing,
    });
    return yield* failed(
      AgentResultError.make({
        sessionId: Option.some(turn.session),
        message: admitted.failure.message,
      }),
    );
  }
  const spec = SessionSpec.make({
    session: RoleSession.make({
      id: turn.session,
      role: supervisor.name,
      agent: supervisorAgent,
      brain,
    }),
    admitted: admitted.success,
    host,
    protocolFrameMib: Option.some(seat.protocolFrameMib),
    conversationSizeMib: seat.conversationSizeMib,
    worker: seat.worker,
    machine: Option.none(),
    cwd: seat.cwd,
    environment: seat.environment,
    // `settings.allow_usage_credits` covers Attempts; the supervisor isn't one.
    allowUsageCredits: true,
  });
  const runtime = yield* harnesses.runtime(brain.harness);
  const restart = RestartState.make({
    usage: Option.map(
      turn.usage,
      ({ totalTokens, costUsd, processUsage, breakdown, longContext }) => ({
        totalTokens,
        costUsd,
        processUsage,
        breakdown,
        longContext,
      }),
    ),
  });
  // The supervisor saves its conversation from its events; no delegation journals it.
  const base = yield* continuationPolicy(spec, turn.message, restart).pipe(
    Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
  );
  const attachments = turn.attachments.map(({ reference, data }) => ({
    type: isAttachmentImage(reference.mediaType) ? ("image" as const) : ("file" as const),
    name: reference.name,
    mediaType: reference.mediaType,
    data,
    path: attachmentPath(seat.cwd, reference),
  }));
  const message = yield* Effect.gen(function* () {
    const native = yield* Option.match(turn.saved, {
      onNone: () =>
        runtime.open(spec, StartPrompt.make({ text: turn.message, attachments }), base, tools),
      onSome: (reference) =>
        runtime.open(
          spec,
          StartResume.make({ reference, attachments }),
          nextTurnPolicy(spec, base, turn.message),
          tools,
        ),
    });
    const collected = yield* Effect.forkScoped(
      Stream.runForEach(native.running.events, (event) =>
        Effect.sync(() => events.push(event)).pipe(Effect.andThen(observe(event))),
      ),
    );
    if (resume) {
      if (native.active) {
        const harnessSessionId = Option.map(turn.saved, ({ id }) => id).pipe(Option.getOrUndefined);
        yield* Effect.logWarning("Supervisor turn refused: the saved session is still running", {
          sessionId: turn.session,
          harnessSessionId,
        });
        return yield* AgentResultError.make({
          sessionId: Option.some(turn.session),
          message: "The supervisor's saved session is still running a turn",
        });
      }
      yield* native.recover([]);
    }
    // A failed session ends its events after the last report, so the failure keeps its usage.
    const result = yield* native.running.result.pipe(Effect.tapError(() => Fiber.await(collected)));
    yield* Fiber.join(collected);
    return result.message;
  }).pipe(
    Effect.scoped,
    Effect.mapError((error) =>
      resume && runtime.lacksConversation?.(error) === true
        ? SupervisorSessionMissing.make({
            sessionId: turn.session,
            message: "The harness no longer has the conversation's saved session.",
          })
        : failed(error),
    ),
    Effect.tapErrorTag("SupervisorSessionMissing", () =>
      Effect.logWarning("The harness no longer has the saved supervisor session", {
        sessionId: turn.session,
        harness: brain.harness,
        harnessSessionId: Option.getOrUndefined(Option.map(turn.saved, ({ id }) => id)),
      }),
    ),
  );
  const saved = Option.firstSomeOf(
    events.map((event) => (event._tag === "SessionStarted" ? event.harnessSession : Option.none())),
  );
  if (Option.isNone(saved)) {
    yield* Effect.logError("Supervisor session saved no conversation", {
      sessionId: turn.session,
      harness: brain.harness,
    });
    return yield* failed(
      AgentResultError.make({
        sessionId: Option.some(turn.session),
        message: `${brain.harness} saved no conversation for the supervisor's next turn`,
      }),
    );
  }
  const usage = Option.orElse(lastUsage(events), () => turn.usage);
  yield* Effect.logInfo("Supervisor turn finished", {
    sessionId: turn.session,
    harness: brain.harness,
    resumed: resume,
    harnessSessionId: saved.value.id,
    ...Option.match(usage, {
      onNone: () => ({}),
      onSome: ({ totalTokens, session }) => ({
        totalTokens,
        ...Option.match(session.pool, { onNone: () => ({}), onSome: (pool) => ({ pool }) }),
      }),
    }),
  });
  return {
    message,
    saved: saved.value,
    usage,
    events,
  } satisfies SupervisorReply;
});
