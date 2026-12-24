import {
  type HostToolResult,
  type HostToolSet,
  runSupervisorTurn,
  SeatRequest,
  SupervisorTurn,
  SupervisorTurnError,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import type { ComputerMessage, InstanceMessage, TurnRequest } from "@usine/api/computer/link";
import type { ConversationId, TurnId } from "@usine/core/conversation";
import type { makeComputerSeats, makeSourceDownloads } from "@usine/executor/supervisor";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Schema, Semaphore } from "effect";
import type { Instance } from "./instance.ts";

type OpenSeat = Extract<TurnRequest, { readonly _tag: "OpenSeat" }>;
type RunTurn = Extract<TurnRequest, { readonly _tag: "RunTurn" }>;

/** Sends a message to the instance. A link that closed drops it. */
export type Send = (message: ComputerMessage) => Effect.Effect<void>;

/** What the turns of a computer use on it. */
export interface TurnPlace {
  readonly seats: Effect.Success<ReturnType<typeof makeComputerSeats>>;
  readonly downloads: Effect.Success<ReturnType<typeof makeSourceDownloads>>;
  readonly instance: Pick<Instance, "attachment">;
}

/** A turn that the instance opened here. */
interface OpenTurn {
  readonly run: Deferred.Deferred<RunTurn>;
  /** The tool calls that the instance runs now, by the computer's ID of the call. */
  readonly calls: Map<number, Deferred.Deferred<HostToolResult>>;
}

/** The harness's usage limit that ended the turn, if one did. */
const limitOf = ({ reason }: SupervisorTurnError) =>
  reason._tag === "AgentCapacityError" ? Option.some({ resetsAt: reason.resetsAt }) : Option.none();

/**
 * Runs the turns that the instance sends over one link, which stop when the scope closes. Turns of
 * different conversations run at once; a turn waits until the previous one of its conversation
 * released the conversation's directory.
 */
export const linkTurns = Effect.fn("ComputerTurns.make")(function* (place: TurnPlace, send: Send) {
  const { seats, downloads, instance } = place;
  const scope = yield* Effect.scope;
  const open = new Map<TurnId, OpenTurn & { readonly fiber: Fiber.Fiber<void> }>();
  const conversations = new Map<ConversationId, Semaphore.Semaphore>();
  const lockOf = (conversation: ConversationId) => {
    const existing = conversations.get(conversation);
    if (existing !== undefined) return existing;
    const lock = Semaphore.makeUnsafe(1);
    conversations.set(conversation, lock);
    return lock;
  };

  const openSeat = Effect.fn("ComputerTurns.open")(function* (request: OpenSeat) {
    const { conversation, session, brain, saved } = request;
    const refusal = yield* seats.brainUnavailable(brain);
    if (Option.isSome(refusal)) return yield* refusal.value;
    const sources = yield* Effect.forEach(request.sources, ({ repository, revision }) =>
      downloads.hold(repository, revision),
    );
    const attachments = yield* Effect.forEach(request.attachments, (reference) =>
      instance.attachment(conversation, reference),
    ).pipe(
      Effect.mapError(({ message }) =>
        SupervisorUnavailable.make({ message: `Can't download the turn's files: ${message}` }),
      ),
    );
    const seat = yield* seats.open(
      SeatRequest.make({
        conversation: session,
        harness: brain.harness,
        model: brain.model,
        sources,
        attachments,
        saved,
      }),
    );
    return { seat, attachments };
  });

  /** The instance's tools as the harness sees them. Each call runs on the instance. */
  const forwarded = (turn: TurnId, calls: OpenTurn["calls"], tools: RunTurn["tools"]) => {
    let last = 0;
    return {
      tools: tools.map((tool) => ({
        ...tool,
        call: Effect.fnUntraced(function* (input, callId) {
          const call = (last += 1);
          const returned = yield* Deferred.make<HostToolResult>();
          calls.set(call, returned);
          yield* send({ _tag: "ToolCalled", turn, call, tool: tool.name, input, callId });
          return yield* Deferred.await(returned).pipe(
            Effect.ensuring(Effect.sync(() => calls.delete(call))),
          );
        }),
      })),
    } satisfies HostToolSet;
  };

  const execute = Effect.fn("ComputerTurns.run")(
    function* (request: OpenSeat, { run, calls }: OpenTurn) {
      const { turn, conversation, session, brain, saved } = request;
      yield* Effect.annotateCurrentSpan({ turn, conversation, harness: brain.harness });
      const opened = yield* Effect.exit(openSeat(request));
      if (Exit.isFailure(opened)) {
        yield* Effect.logWarning("Refused a supervisor turn", { turn, cause: opened.cause });
        return yield* send({
          _tag: "SeatRefused",
          turn,
          message: Option.match(Cause.findErrorOption(opened.cause), {
            onNone: () => "The turn couldn't start on the computer. Its usine log has the cause.",
            onSome: ({ message }) => message,
          }),
        });
      }
      const { seat, attachments } = opened.value;
      yield* send({ _tag: "SeatOpened", turn, cwd: seat.cwd, restored: seat.restored });
      const { prompt, usage, tools } = yield* Deferred.await(run);
      yield* Effect.logInfo("Running a supervisor turn", {
        turn,
        harness: brain.harness,
        model: brain.model,
        restored: seat.restored,
      });
      const reply = yield* runSupervisorTurn<Record<never, never>>(
        SupervisorTurn.make({
          session,
          brain,
          seat,
          saved: seat.restored ? saved : Option.none(),
          usage,
          message: prompt,
          attachments,
        }),
        forwarded(turn, calls, tools),
        (event) => send({ _tag: "TurnEmitted", turn, event }),
      ).pipe(Effect.exit);
      if (Exit.isSuccess(reply)) {
        const { message, saved: reopened, usage: spent } = reply.value;
        yield* Effect.logInfo("A supervisor turn answered", { turn });
        return yield* send({
          _tag: "TurnAnswered",
          turn,
          message,
          session: reopened,
          usage: spent,
        });
      }
      const failure = Cause.findErrorOption(reply.cause);
      const ended = Option.filter(failure, Schema.is(SupervisorTurnError));
      yield* Effect.logWarning("A supervisor turn failed", { turn, cause: reply.cause });
      return yield* send({
        _tag: "TurnFailed",
        turn,
        message: Option.match(failure, {
          onNone: () => "The harness stopped unexpectedly. The computer's usine log has the cause.",
          onSome: ({ message }) => message,
        }),
        limit: Option.flatMap(ended, limitOf),
        usage: Option.flatMap(ended, ({ usage: spent }) => spent),
      });
    },
    Effect.scoped,
    (run, { conversation }) => Semaphore.withPermit(lockOf(conversation), run),
  );

  const receive = Effect.fnUntraced(function* (request: TurnRequest) {
    if (request._tag === "OpenSeat") {
      const turn: OpenTurn = { run: yield* Deferred.make<RunTurn>(), calls: new Map() };
      const fiber = yield* execute(request, turn).pipe(Effect.forkIn(scope));
      open.set(request.turn, { ...turn, fiber });
      return;
    }
    const turn = open.get(request.turn);
    if (turn === undefined)
      return yield* Effect.logDebug("Ignored a message about a turn that isn't open", {
        turn: request.turn,
        message: request._tag,
      });
    switch (request._tag) {
      case "RunTurn":
        yield* Deferred.succeed(turn.run, request);
        return;
      case "ToolReturned": {
        const { isError, text } = request;
        const call = turn.calls.get(request.call);
        if (call !== undefined) yield* Deferred.succeed(call, { isError, text });
        return;
      }
      case "CloseSeat":
        open.delete(request.turn);
        // Stopping a harness can take seconds, and must not hold up the other turns' messages.
        yield* Effect.forkIn(Fiber.interrupt(turn.fiber), scope);
        return;
    }
  });
  return { receive };
});

/** Whether the instance's `message` is about one of the computer's turns. */
export const isTurnRequest = (message: InstanceMessage): message is TurnRequest =>
  message._tag === "OpenSeat" ||
  message._tag === "RunTurn" ||
  message._tag === "ToolReturned" ||
  message._tag === "CloseSeat";
