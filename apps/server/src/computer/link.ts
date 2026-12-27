import {
  type ComputerMessage,
  decodeInstanceFrame,
  encodeComputerFrame,
  type InstanceMessage,
  LINK_PATH,
  LINK_PING_MILLIS,
  LINK_PROTOCOL,
  LINK_SILENCE_MILLIS,
} from "@usine/api/computer/link";
import { type ComputerId, type ComputerName, MAX_COMPUTERS } from "@usine/core/computer";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Equal,
  Option,
  Queue,
  Random,
  Redacted,
  Ref,
} from "effect";
import { Socket } from "effect/socket";
import type { ServerOrigin } from "../deployment.ts";
import type { Instance } from "./instance.ts";
import { ComputerLinkEnded } from "./errors.ts";
import type { WriteReport } from "./report.ts";
import { isTurnRequest, linkTurns, type TurnPlace } from "./turns.ts";

/** Which computer the process is, and how it reaches the instance. */
export interface LinkOptions {
  readonly origin: ServerOrigin;
  readonly token: Redacted.Redacted<string>;
  readonly id: ComputerId;
  readonly name: ComputerName;
  /** The version of this `@usine/server`. */
  readonly version: string;
}

const FIRST_RETRY_MILLIS = 1_000;
const LAST_RETRY_MILLIS = 30_000;
/** How old a report of the agents can be when a retry sends it, instead of checking them again. */
const REPORT_MILLIS = Duration.toMillis("10 minutes");

const endedMessage = {
  replaced: "Another usine process connected as this computer, so this one stopped.",
  removed:
    "A member removed this computer from the instance. To add it back, start usine computer with a new --id.",
  limit: `You already have ${MAX_COMPUTERS} computers on this instance. Remove one, then start usine computer again.`,
} as const;

/** Fails when the instance ends the link for good; every other message is the link's own. */
const ending = (message: InstanceMessage) => {
  switch (message._tag) {
    case "ProtocolMismatch":
      return Effect.fail(
        ComputerLinkEnded.make({ reason: `update-${message.update}`, message: message.message }),
      );
    case "LinkEnded":
      return Effect.fail(
        ComputerLinkEnded.make({ reason: message.reason, message: endedMessage[message.reason] }),
      );
    default:
      return Effect.void;
  }
};

/**
 * Checks the agents of `place`, and keeps the last report, so that retries while the instance can't
 * be reached don't start each harness again.
 */
const agentReports = Effect.fnUntraced(function* (place: TurnPlace, computer: ComputerId) {
  const last = yield* Ref.make(
    Option.none<{
      readonly harnesses: Effect.Success<TurnPlace["seats"]["inspect"]>;
      readonly at: number;
    }>(),
  );
  const check = Effect.gen(function* () {
    const harnesses = yield* place.seats.inspect;
    const at = yield* Clock.currentTimeMillis;
    yield* Ref.set(last, Option.some({ harnesses, at }));
    return harnesses;
  });
  /** The last report, or a new one when that is too old. `reused` tells which. */
  const recent = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const kept = yield* Ref.get(last);
    if (Option.isSome(kept) && now - kept.value.at < REPORT_MILLIS) {
      yield* Effect.logInfo("Connecting with the last report of the agents", {
        computer,
        seconds: Math.round((now - kept.value.at) / 1000),
      });
      return { harnesses: kept.value.harnesses, reused: true };
    }
    yield* Effect.logInfo("Checking the agents before connecting", {
      computer,
      reason: Option.isNone(kept) ? "no report yet" : "the last report is too old",
    });
    return { harnesses: yield* check, reused: false };
  });
  return { check, recent };
});

/**
 * Opens the link once and runs the turns that the instance sends, until the link closes, which
 * stops them. `welcomed` runs when the instance accepts the computer.
 */
const converse = Effect.fn("ComputerLink.connect")(function* (
  options: LinkOptions,
  place: TurnPlace,
  agents: Effect.Success<ReturnType<typeof agentReports>>,
  welcomed: Effect.Effect<void>,
  report: WriteReport,
) {
  yield* Effect.annotateCurrentSpan({ origin: options.origin, computer: options.id });
  // The instance waits for `Hello` only for a while, and a slow harness can take longer.
  const { harnesses, reused } = yield* agents.recent;
  const socket = yield* Socket.makeWebSocket(
    new URL(LINK_PATH, options.origin.replace(/^http/u, "ws")).href,
    { headers: { authorization: `Bearer ${Redacted.value(options.token)}` } },
  );
  const pull = yield* Socket.readerString(socket);
  const { write } = yield* socket.writer;
  const send = (message: ComputerMessage) =>
    encodeComputerFrame(message).pipe(
      Effect.orDie,
      Effect.flatMap(write),
      Effect.catchTag("SocketError", (error) =>
        Effect.logInfo("A closed link dropped a message", {
          message: message._tag,
          turn: "turn" in message ? message.turn : undefined,
          error: error.message,
        }),
      ),
    );
  const greet = (reports: typeof harnesses) =>
    send({
      _tag: "Hello",
      protocol: LINK_PROTOCOL,
      version: options.version,
      computer: options.id,
      name: options.name,
      harnesses: reports,
    });
  yield* greet(harnesses);
  // The instance records the sign-in of a turn from the last report before its seat opens.
  const current = yield* Deferred.make<void>();
  if (!reused) yield* Deferred.succeed(current, undefined);
  const reported = Effect.gen(function* () {
    if (yield* Deferred.isDone(current)) return;
    yield* Effect.logInfo("A turn waits: the agents are checked again first", {
      computer: options.id,
    });
    yield* Deferred.await(current);
  });
  const turns = yield* linkTurns(place, send, (open) => report({ _tag: "Turns", open }), reported);
  // Requests that arrive during a check share the next one, so checks never add up.
  const checks = yield* Queue.sliding<"reconnected" | "requested">(1);
  const answer = Effect.fn("ComputerLink.checkAgents")(function* () {
    yield* Effect.annotateCurrentSpan({ computer: options.id });
    yield* Effect.logInfo("Checking the agents again", {
      computer: options.id,
      reason: "the instance asked",
    });
    yield* send({ _tag: "HarnessesChecked", harnesses: yield* agents.check });
    yield* Deferred.succeed(current, undefined);
  });
  /**
   * Says `Hello` again when something changed since the first one. The instance takes any
   * `HarnessesChecked` as the answer to a request, which can cross this report on the network.
   */
  const refresh = Effect.fn("ComputerLink.refreshAgents")(function* () {
    yield* Effect.annotateCurrentSpan({ computer: options.id });
    yield* Effect.logInfo("Checking the agents again", {
      computer: options.id,
      reason: "the computer connected with an earlier report",
    });
    const checked = yield* agents.check;
    if (Equal.equals(checked, harnesses))
      return yield* Effect.logInfo("Sending no new report: the agents didn't change", {
        computer: options.id,
      });
    yield* Effect.logInfo("Sending a new report: the agents changed", { computer: options.id });
    yield* greet(checked);
  });
  // The check that answers a request is newer, so the member doesn't wait for this one first.
  const refreshUntilAsked = Effect.raceFirst(
    Effect.as(refresh(), false),
    Effect.as(Queue.peek(checks), true),
  ).pipe(
    Effect.flatMap((asked) =>
      asked
        ? Effect.logInfo("Stopped a check of the agents: the instance asked for a newer one", {
            computer: options.id,
          })
        : Deferred.succeed(current, undefined),
    ),
  );
  yield* Queue.take(checks).pipe(
    Effect.flatMap((reason) => (reason === "requested" ? answer() : refreshUntilAsked)),
    Effect.forever,
    Effect.forkScoped,
  );
  const openedAt = yield* Clock.currentTimeMillis;
  const heardAt = yield* Ref.make(openedAt);

  const receive = Effect.fnUntraced(function* (message: InstanceMessage) {
    yield* ending(message);
    if (isTurnRequest(message)) return yield* turns.receive(message);
    if (message._tag === "Welcome") {
      yield* Effect.logInfo("Connected to the instance", {
        origin: options.origin,
        name: message.name,
        harnesses: harnesses
          .filter(({ meetsMinimum, signedIn }) => meetsMinimum && signedIn)
          .map(({ harness }) => harness)
          .join(", "),
      });
      yield* report({ _tag: "Connected", name: message.name });
      yield* welcomed;
      // The member can have installed or signed in to an agent since the report that `Hello` had.
      // A request that came first and still waits finds that too, and must not lose its place.
      if (reused && (yield* Queue.size(checks)) === 0) yield* Queue.offer(checks, "reconnected");
    }
    if (message._tag === "CheckHarnesses") yield* Queue.offer(checks, "requested");
  });
  const incoming = Effect.forever(
    Effect.gen(function* () {
      const frames = yield* pull;
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.set(heardAt, now);
      for (const frame of frames) {
        const message = yield* decodeInstanceFrame(frame);
        yield* receive(message);
      }
    }),
  );
  // A computer that slept notices here that its link is gone.
  const pings = Effect.gen(function* () {
    let quiet = 0;
    while (quiet <= LINK_SILENCE_MILLIS) {
      yield* send({ _tag: "Ping" });
      yield* Effect.sleep(Duration.millis(LINK_PING_MILLIS));
      const heard = yield* Ref.get(heardAt);
      quiet = (yield* Clock.currentTimeMillis) - heard;
    }
    yield* Effect.logWarning("The instance went silent", { origin: options.origin });
  });
  yield* Effect.raceFirst(incoming, pings);
}, Effect.scoped);

/**
 * Keeps the computer's link to its instance open, and opens it again with a growing delay when it
 * closes. Fails with `ComputerLinkEnded` when the instance refuses the token or ends the link.
 * `report` takes what changes on the way.
 */
export const keepLinked = Effect.fnUntraced(function* (
  options: LinkOptions,
  place: TurnPlace,
  instance: Pick<Instance, "refusal">,
  report: WriteReport = () => Effect.void,
) {
  const attempts = yield* Ref.make(0);
  const agents = yield* agentReports(place, options.id);
  while (true) {
    yield* converse(options, place, agents, Ref.set(attempts, 0), report).pipe(
      Effect.catchTags({
        SocketError: (error) =>
          Effect.logWarning("The link to the instance closed", {
            origin: options.origin,
            reason: error.message,
          }),
        SchemaError: (error) =>
          Effect.logError("The instance sent a message that this version can't read", {
            origin: options.origin,
            issue: error.message,
          }),
      }),
    );
    yield* report({ _tag: "Disconnected" });
    const refusal = yield* instance.refusal;
    if (Option.isSome(refusal))
      return yield* ComputerLinkEnded.make({
        reason: "refused",
        message: `The instance refused this computer: ${refusal.value}`,
      });
    const attempt = yield* Ref.getAndUpdate(attempts, (count) => count + 1);
    const jitter = yield* Random.nextBetween(0.5, 1);
    const delay = Math.min(FIRST_RETRY_MILLIS * 2 ** attempt, LAST_RETRY_MILLIS) * jitter;
    yield* Effect.logInfo("Connecting to the instance again", { seconds: Math.ceil(delay / 1000) });
    yield* Effect.sleep(Duration.millis(delay));
  }
});
