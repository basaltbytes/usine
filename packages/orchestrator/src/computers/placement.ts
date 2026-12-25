import { AgentCapacityError, AgentResultError, WorkingDirectory } from "@usine/agents/runtime";
import {
  hostToolSet,
  type HostTool,
  type HostToolSet,
  LinkedComputer,
  type RunSupervisorTurn,
  type SeatRequest,
  type SupervisorPlacementService,
  type SupervisorAnswer,
  SupervisorSeat,
  SupervisorSessionMissing,
  type SupervisorTurn,
  SupervisorTurnError,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import { type AgentSessionEvent, HarnessSession } from "@usine/core/agent/session";
import type { ComputerName, HarnessReport } from "@usine/core/computer";
import type { Turn } from "@usine/core/conversation";
import {
  LINK_MAX_CALLS,
  LINK_MAX_TURN_BYTES,
  LINK_OPEN_MINUTES,
  type ToolDefinition,
  type TurnMessage,
  type TurnRequest,
} from "@usine/api/computer/link";
import { agentRefusal } from "@usine/api/computer/agents";
import { sentence } from "@usine/api/computer/sentences";
import { WorkerName } from "@usine/core/worker";
import { type Cause, Duration, Effect, Option, Queue, Ref, type Schema, Semaphore } from "effect";
import { type ComputerLink, type LinkedTurn, linkFrame } from "./link.ts";

/** The worker name that a turn on a member's computer carries in logs. */
const COMPUTER_WORKER = WorkerName.make("computer");

/** How many messages of a turn wait here while the instance handles the ones before them. */
const TURN_MESSAGES = 16;

/** The failure of a turn whose computer went away. */
const disconnectedMessage = (name: ComputerName) => sentence("disconnected", { computer: name });

const unavailable = (message: string) => SupervisorUnavailable.make({ message });

/**
 * Why the harness `label`, with its last `report`, can't run a turn on the computer `name`, or
 * `None` when it can.
 */
export const harnessRefusal = (
  name: ComputerName,
  label: string,
  report: Option.Option<HarnessReport>,
): Option.Option<string> => {
  if (Option.isNone(report)) return Option.some(`${name} can't run ${label}.`);
  const { minimumVersion, problem } = report.value;
  return Option.map(agentRefusal(report.value), (reason) => {
    switch (reason) {
      case "notInstalled":
        return `${label} isn't installed on ${name}.`;
      case "updateRequired":
        return `${label} on ${name} is older than ${minimumVersion}. Update it there.`;
      case "notSignedIn":
        return Option.getOrElse(problem, () => `${label} isn't signed in on ${name}.`);
      case "noModels":
        return `${label} on ${name} offers no models. Check its account there.`;
    }
  });
};

/** The last report of `harness` on the computer of `link`. */
export const lastReport = (link: ComputerLink, harness: Harness) =>
  Effect.map(Ref.get(link.computer), ({ name, harnesses }) => ({
    name,
    report: Option.fromUndefinedOr(harnesses.find((report) => report.harness === harness)),
  }));

const definitionOf = ({ name, group, description, parameters }: HostTool): ToolDefinition => {
  const definition = {
    name,
    description,
    // SAFETY: a JSON Schema document is a JSON object; the frame's schema checks it.
    parameters: parameters as Record<string, Schema.Json>,
  };
  return group === undefined ? definition : { ...definition, group };
};

/**
 * The supervisor placement of `turn`, which runs `brain` with the harness `label`, on the computer
 * of its member, over that computer's open `link`. The computer's own usine process runs the
 * harness there; this side sends it the turn, runs the tool calls that it forwards, and passes on
 * its events. When the link closes, the turn fails.
 */
export const computerPlacement = (
  link: ComputerLink,
  turn: Pick<Turn, "id" | "conversation">,
  brain: BrainSpec,
  label: string,
): SupervisorPlacementService<"computer"> => {
  const nameNow = Effect.map(Ref.get(link.computer), ({ name }) => name);

  /**
   * Sends `message` while the link is open and the turn has bytes left. A message beyond the bytes
   * ends the turn's messages, so that `run` fails at the limit.
   */
  const sendWithin = Effect.fnUntraced(function* (linked: LinkedTurn, message: TurnRequest) {
    // The messages of a link that closed have ended, and its token may have lost its access.
    if (!link.isOpen())
      return yield* Effect.logInfo("Dropped a message to a computer whose link closed", {
        computer: link.id,
        turn: turn.id,
        message: message._tag,
      });
    const frame = yield* linkFrame(message);
    const total = yield* Ref.updateAndGet(linked.bytes, (sent) => sent + frame.bytes);
    if (total <= LINK_MAX_TURN_BYTES) return yield* link.send(frame);
    yield* Effect.logWarning("Kept back a message beyond the bytes of a computer's turn", {
      computer: link.id,
      turn: turn.id,
      message: message._tag,
      bytes: frame.bytes,
      total,
      limit: LINK_MAX_TURN_BYTES,
    });
    yield* Queue.end(linked.messages);
  });

  const brainUnavailable = Effect.fn("SupervisorComputerLink.brainUnavailable")(function* ({
    harness,
  }: BrainSpec) {
    const { name, report } = yield* lastReport(link, harness);
    return Option.map(harnessRefusal(name, label, report), unavailable);
  });

  const open = Effect.fn("SupervisorComputerLink.open")(function* (request: SeatRequest) {
    yield* Effect.annotateCurrentSpan({
      computer: link.id,
      turn: turn.id,
      harness: request.harness,
      sources: request.sources.length,
    });
    const name = yield* nameNow;
    const refusal = yield* brainUnavailable(brain);
    if (Option.isSome(refusal)) {
      yield* Effect.logWarning("Kept a turn from a computer whose harness can't run it", {
        computer: link.id,
        turn: turn.id,
        harness: request.harness,
        reason: refusal.value.message,
      });
      return yield* refusal.value;
    }
    const linked = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const registered: LinkedTurn = {
          messages: yield* Queue.bounded<TurnMessage, Cause.Done>(TURN_MESSAGES),
          bytes: yield* Ref.make(0),
          sources: request.sources,
        };
        // A link that closed before this turn registered has no one left to end its messages.
        if (!link.isOpen()) return yield* unavailable(disconnectedMessage(name));
        link.turns.set(turn.id, registered);
        return registered;
      }),
      ({ messages }) =>
        Effect.gen(function* () {
          link.turns.delete(turn.id);
          // The link goes on reading when it waits to add a message of this turn.
          yield* Queue.shutdown(messages);
          // The computer stops the turn even when the turn has no bytes left.
          yield* Effect.flatMap(linkFrame({ _tag: "CloseSeat", turn: turn.id }), link.send);
        }),
    );
    yield* sendWithin(linked, {
      _tag: "OpenSeat",
      turn: turn.id,
      conversation: turn.conversation,
      session: request.conversation,
      brain,
      saved: request.saved,
      sources: request.sources.map(({ repository, revision }) => ({ repository, revision })),
      attachments: request.attachments.map(({ reference }) => reference),
    });
    const answer = yield* Queue.take(linked.messages).pipe(
      Effect.mapError(() => unavailable(disconnectedMessage(name))),
      Effect.timeoutOrElse({
        duration: Duration.minutes(LINK_OPEN_MINUTES),
        orElse: () =>
          Effect.logWarning("A computer didn't open a turn's seat in time", {
            computer: link.id,
            turn: turn.id,
            minutes: LINK_OPEN_MINUTES,
          }).pipe(
            Effect.andThen(
              unavailable(
                `${name} wasn't ready for this turn after ${LINK_OPEN_MINUTES} minutes. Try again.`,
              ),
            ),
          ),
      }),
    );
    if (answer._tag === "SeatRefused") {
      yield* Effect.logWarning("A computer refused a supervisor turn", {
        computer: link.id,
        turn: turn.id,
        reason: answer.message,
      });
      return yield* unavailable(answer.message);
    }
    if (answer._tag !== "SeatOpened")
      return yield* unavailable(`${name} answered out of turn. Update usine on it.`);
    yield* Effect.logInfo("Opened a supervisor turn on a member's computer", {
      computer: link.id,
      turn: turn.id,
      harness: request.harness,
      restored: answer.restored,
    });
    return SupervisorSeat.make({
      host: LinkedComputer.make({ name }),
      placement: "computer",
      worker: COMPUTER_WORKER,
      cwd: WorkingDirectory.make(answer.cwd),
      environment: {},
      credential: "host-login",
      restored: answer.restored,
    });
  });

  const run = Effect.fn("SupervisorComputerLink.run")(function* (
    request: SupervisorTurn,
    { tools }: HostToolSet,
    observe: (event: AgentSessionEvent) => Effect.Effect<void>,
  ) {
    yield* Effect.annotateCurrentSpan({ computer: link.id, turn: turn.id, tools: tools.length });
    const sessionId = Option.some(request.session);
    /** The last usage that the turn's events reported, or else that of the earlier turns. */
    const spent = yield* Ref.make(request.usage);
    const failed = Effect.fnUntraced(function* (reason: AgentCapacityError | AgentResultError) {
      return yield* SupervisorTurnError.make({
        sessionId: request.session,
        reason,
        usage: yield* Ref.get(spent),
        message: reason.message,
      });
    });
    const lost = Effect.flatMap(nameNow, (name) =>
      failed(AgentResultError.make({ sessionId, message: disconnectedMessage(name) })),
    );
    const registered = link.turns.get(turn.id);
    if (registered === undefined) return yield* lost;
    const call = Effect.fn("SupervisorComputerLink.call")(function* (
      called: Extract<TurnMessage, { readonly _tag: "ToolCalled" }>,
    ) {
      yield* Effect.annotateCurrentSpan({ turn: turn.id, tool: called.tool });
      const tool = tools.find(({ name }) => name === called.tool);
      const result =
        tool === undefined
          ? { isError: true, text: `This turn has no tool ${called.tool}` }
          : yield* tool.call(called.input, called.callId);
      yield* sendWithin(registered, {
        _tag: "ToolReturned",
        turn: turn.id,
        call: called.call,
        ...result,
      });
    });
    const outOfTurn = failed(
      AgentResultError.make({
        sessionId,
        message: "The computer answered out of turn. Update usine on it.",
      }),
    );
    const calls = yield* Semaphore.make(LINK_MAX_CALLS);
    const callWithin = Effect.fnUntraced(function* (
      called: Extract<TurnMessage, { readonly _tag: "ToolCalled" }>,
    ) {
      const ran = yield* call(called).pipe(calls.withPermitsIfAvailable(1));
      if (Option.isSome(ran)) return;
      yield* Effect.logWarning("Refused a tool call beyond the limit of a computer's turn", {
        computer: link.id,
        turn: turn.id,
        tool: called.tool,
        limit: LINK_MAX_CALLS,
      });
      yield* sendWithin(registered, {
        _tag: "ToolReturned",
        turn: turn.id,
        call: called.call,
        isError: true,
        text: `This turn already waits for ${LINK_MAX_CALLS} tool calls. Call the tool again when one returns.`,
      });
    });
    yield* sendWithin(registered, {
      _tag: "RunTurn",
      turn: turn.id,
      prompt: request.message,
      resume: Option.isSome(request.saved),
      usage: request.usage,
      tools: tools.map(definitionOf),
    });
    let started = false;
    while (true) {
      const message = yield* Effect.option(Queue.take(registered.messages));
      if ((yield* Ref.get(registered.bytes)) > LINK_MAX_TURN_BYTES)
        return yield* failed(
          AgentResultError.make({
            sessionId,
            message: `The turn sent more than ${LINK_MAX_TURN_BYTES / 1024 ** 2} MiB between the computer and the instance.`,
          }),
        );
      if (Option.isNone(message)) return yield* lost;
      const { value } = message;
      switch (value._tag) {
        case "TurnEmitted":
          if (value.event._tag === "SessionTokensUpdated")
            yield* Ref.set(spent, Option.some(value.event));
          if (value.event._tag === "SessionStarted") started = true;
          yield* observe(value.event);
          break;
        case "ToolCalled":
          yield* Effect.forkScoped(callWithin(value));
          break;
        case "TurnAnswered":
          // Every harness reports its session before it answers.
          if (!started) return yield* outOfTurn;
          return {
            message: value.message,
            // A session is reopened only on the computer that saved it.
            saved: HarnessSession.make({ ...value.session, computer: Option.some(link.id) }),
            usage: yield* Ref.get(spent),
          } satisfies SupervisorAnswer;
        case "SessionMissing":
          if (Option.isNone(request.saved)) return yield* outOfTurn;
          return yield* SupervisorSessionMissing.make({
            sessionId: request.session,
            message: "The computer no longer has the conversation's saved session.",
          });
        case "TurnFailed":
          return yield* failed(
            Option.match(value.limit, {
              onNone: () => AgentResultError.make({ sessionId, message: value.message }),
              onSome: ({ resetsAt }) =>
                AgentCapacityError.make({ sessionId, message: value.message, resetsAt }),
            }),
          );
        default:
          return yield* outOfTurn;
      }
    }
  }, Effect.scoped);
  const runTurn: RunSupervisorTurn = (request, tools, observe) =>
    Effect.isEffect(tools)
      ? Effect.flatMap(hostToolSet(tools), (bound) => run(request, bound, observe))
      : run(request, tools, observe);

  const connected = Effect.map(nameNow, (name) =>
    link.isOpen() ? Option.none() : Option.some(unavailable(`${name} isn't connected.`)),
  );
  return {
    kind: "computer",
    tools: "read",
    // Only the turns of the computer's own member get this placement.
    refusal: () => Option.none(),
    unavailable: connected,
    checked: connected,
    brainUnavailable,
    open,
    run: runTurn,
    // The harness saves its sessions in its own home on the computer.
    save: () => Effect.void,
  };
};
