import {
  type HostToolResult,
  type HostToolSet,
  runSupervisorTurn,
  SeatRequest,
  SupervisorSessionMissing,
  SupervisorTurn,
  SupervisorTurnError,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import {
  type ComputerMessage,
  type InstanceMessage,
  LINK_MAX_CALLS,
  LINK_MAX_TURNS,
  type TurnMessage,
  type TurnRequest,
} from "@usine/api/computer/link";
import { type AgentSessionEvent, PoolRateLimitsUpdated } from "@usine/core/agent/session";
import type { ConversationId, TurnId } from "@usine/core/conversation";
import type { makeComputerSeats, makeSourceDownloads } from "@usine/executor/supervisor";
import { Cause, Deferred, Effect, Exit, Option, Queue, Schema, Semaphore } from "effect";
import { hidingHome } from "./home.ts";
import type { Instance } from "./instance.ts";

type OpenSeat = Extract<TurnRequest, { readonly _tag: "OpenSeat" }>;
type RunTurn = Extract<TurnRequest, { readonly _tag: "RunTurn" }>;

/** Sends a message to the instance. A link that closed drops it. */
export type Send = (message: ComputerMessage) => Effect.Effect<void>;

/** What the turns of a computer use on it. */
export interface TurnPlace {
  readonly seats: Pick<
    Effect.Success<ReturnType<typeof makeComputerSeats>>,
    "inspect" | "brainUnavailable" | "open"
  >;
  readonly downloads: Effect.Success<ReturnType<typeof makeSourceDownloads>>;
  readonly instance: Pick<Instance, "attachment">;
  /** The paths of the member's home folder, which the turns' messages show as `~`. */
  readonly homes: ReadonlyArray<string>;
}

/** A turn that the instance opened here. */
interface OpenTurn {
  /** Completes when the instance closes the turn. */
  readonly closed: Deferred.Deferred<void>;
  /** The instance's request to run the turn, and the next one after a session was missing. */
  readonly run: Queue.Queue<RunTurn>;
  /** The tool calls that the instance runs now, by the computer's ID of the call. */
  readonly calls: Map<number, Deferred.Deferred<HostToolResult>>;
}

/** Returns `event` without the account that it names: other members can read a turn's events. */
const withoutLogin = (event: AgentSessionEvent): AgentSessionEvent =>
  event._tag === "PoolRateLimitsUpdated"
    ? PoolRateLimitsUpdated.make({ ...event, login: Option.none() })
    : event;

/** The harness's usage limit that ended the turn, if one did. */
const limitOf = ({ reason }: SupervisorTurnError) =>
  reason._tag === "AgentCapacityError" ? Option.some({ resetsAt: reason.resetsAt }) : Option.none();

/** The result of a tool call with two fields that differ only in how they write the home folder. */
const AMBIGUOUS_INPUT =
  "The tool didn't run. Two fields of its input have the same name once the home folder is written as ~. Name each path once.";

/**
 * How many turns this computer keeps: those that run, and as many that wait for one that stops. The
 * instance sends the next turn as soon as one answered, which is before its harness has stopped.
 */
const MAX_KEPT_TURNS = 2 * LINK_MAX_TURNS;

/**
 * Runs the turns that the instance sends over one link, which stop when the scope closes. Turns of
 * different conversations run at once, up to `LINK_MAX_TURNS`, and the next ones wait; a turn also
 * waits until the previous one of its conversation released the conversation's directory. It
 * refuses a turn beyond `MAX_KEPT_TURNS`. `changed` takes how many turns are open each time that
 * one opens or ends. Each turn waits for `ready` before its seat opens.
 */
export const linkTurns = Effect.fn("ComputerTurns.make")(function* (
  place: TurnPlace,
  sendToInstance: Send,
  changed: (open: number) => Effect.Effect<void> = () => Effect.void,
  ready: Effect.Effect<void> = Effect.void,
) {
  const { seats, downloads, instance, homes } = place;
  const { hide, isAmbiguous } = hidingHome(homes);
  const send = (message: TurnMessage) => Effect.flatMap(hide(message), sendToInstance);
  const scope = yield* Effect.scope;
  const open = new Map<TurnId, OpenTurn>();
  const slots = yield* Semaphore.make(LINK_MAX_TURNS);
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
  const forwarded = Effect.fnUntraced(function* (
    turn: TurnId,
    calls: OpenTurn["calls"],
    tools: RunTurn["tools"],
  ) {
    let last = 0;
    // The instance refuses a call beyond this limit, so the harness's other calls wait here.
    const running = yield* Semaphore.make(LINK_MAX_CALLS);
    return {
      tools: tools.map((tool) => ({
        ...tool,
        call: Effect.fnUntraced(function* (input, callId) {
          if (isAmbiguous(input)) {
            yield* Effect.logWarning("Refused a tool call that names one path twice", {
              turn,
              tool: tool.name,
            });
            return { isError: true, text: AMBIGUOUS_INPUT };
          }
          const call = (last += 1);
          const returned = yield* Deferred.make<HostToolResult>();
          calls.set(call, returned);
          yield* send({ _tag: "ToolCalled", turn, call, tool: tool.name, input, callId });
          return yield* Deferred.await(returned).pipe(
            Effect.ensuring(Effect.sync(() => calls.delete(call))),
          );
        }, running.withPermit),
      })),
    } satisfies HostToolSet;
  });

  const execute = Effect.fn("ComputerTurns.run")(
    function* (request: OpenSeat, { run, calls }: OpenTurn) {
      const { turn, conversation, session, brain, saved } = request;
      yield* Effect.annotateCurrentSpan({ turn, conversation, harness: brain.harness });
      yield* ready;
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
      /** Runs the turn as the instance's next request says. */
      const runNext = Effect.gen(function* () {
        const { prompt, resume, usage, tools } = yield* Queue.take(run);
        yield* Effect.logInfo("Running a supervisor turn", {
          turn,
          harness: brain.harness,
          model: brain.model,
          resume,
        });
        const hostTools = yield* forwarded(turn, calls, tools);
        return yield* runSupervisorTurn<Record<never, never>>(
          SupervisorTurn.make({
            session,
            brain,
            seat,
            saved: resume && seat.restored ? saved : Option.none(),
            usage,
            message: prompt,
            attachments,
          }),
          hostTools,
          (event) => send({ _tag: "TurnEmitted", turn, event: withoutLogin(event) }),
        );
      });
      const reply = yield* runNext.pipe(
        // A turn without a saved session never misses one, so the second run is the last.
        Effect.catchIf(Schema.is(SupervisorSessionMissing), () =>
          send({ _tag: "SessionMissing", turn }).pipe(Effect.andThen(runNext)),
        ),
        Effect.exit,
      );
      if (Exit.isSuccess(reply)) {
        const { message, saved: session } = reply.value;
        yield* Effect.logInfo("A supervisor turn answered", { turn });
        return yield* send({ _tag: "TurnAnswered", turn, message, session });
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
      });
    },
    Effect.scoped,
    (run, { conversation }) => Semaphore.withPermit(lockOf(conversation), run),
  );

  /** Runs the turn of `request` until it ends or the instance closes it. */
  const start = (request: OpenSeat, opened: OpenTurn) =>
    execute(request, opened).pipe(
      slots.withPermit,
      Effect.raceFirst(Deferred.await(opened.closed)),
      Effect.ensuring(
        Effect.suspend(() => {
          open.delete(request.turn);
          return changed(open.size);
        }),
      ),
    );

  const receive = Effect.fnUntraced(function* (request: TurnRequest) {
    const turn = open.get(request.turn);
    if (request._tag === "OpenSeat") {
      if (turn !== undefined)
        return yield* Effect.logWarning("Ignored a second request to open a turn", {
          turn: request.turn,
          conversation: request.conversation,
        });
      if (open.size >= MAX_KEPT_TURNS) {
        yield* Effect.logWarning("Refused a turn beyond the limit of this computer", {
          turn: request.turn,
          limit: MAX_KEPT_TURNS,
        });
        return yield* send({
          _tag: "SeatRefused",
          turn: request.turn,
          message: "The computer has too many turns. Try again when one ends.",
        });
      }
      const opened: OpenTurn = {
        closed: yield* Deferred.make<void>(),
        run: yield* Queue.dropping<RunTurn>(1),
        calls: new Map(),
      };
      open.set(request.turn, opened);
      yield* changed(open.size);
      yield* start(request, opened).pipe(Effect.forkIn(scope));
      return;
    }
    if (turn === undefined)
      // This includes the `CloseSeat` that the instance sends for a turn that ended here.
      return yield* Effect.logInfo("Ignored a message about a turn that isn't open", {
        turn: request.turn,
        message: request._tag,
      });
    switch (request._tag) {
      case "RunTurn":
        if (!(yield* Queue.offer(turn.run, request)))
          yield* Effect.logWarning("Ignored a second request to run a turn", {
            turn: request.turn,
          });
        return;
      case "ToolReturned": {
        const { isError, text } = request;
        const call = turn.calls.get(request.call);
        if (call !== undefined) yield* Deferred.succeed(call, { isError, text });
        else
          yield* Effect.logInfo("Ignored the result of a tool call that ended", {
            turn: request.turn,
            call: request.call,
          });
        return;
      }
      case "CloseSeat":
        // The turn's own fiber stops the harness, which can take seconds.
        yield* Deferred.succeed(turn.closed, undefined);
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
