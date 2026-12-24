import {
  ComputerFrame,
  type ComputerMessage,
  InstanceFrame,
  type InstanceMessage,
  LINK_PATH,
  LINK_PING_MILLIS,
  LINK_PROTOCOL,
  LINK_SILENCE_MILLIS,
} from "@usine/api/computer/link";
import type { ComputerId, ComputerName } from "@usine/core/computer";
import { type Brand, Clock, Duration, Effect, Option, Random, Redacted, Ref, Schema } from "effect";
import { Socket } from "effect/socket";
import type { ServerOrigin } from "../deployment.ts";
import type { Instance } from "./instance.ts";
import { isTurnRequest, makeTurns, type TurnPlace } from "./turns.ts";

/** The instance refused the computer or ended its link for good. */
export class ComputerLinkEnded extends Schema.TaggedError<
  ComputerLinkEnded,
  Brand.Brand<"@usine/server/computer/link/ComputerLinkEnded">
>("@usine/server/ComputerLinkEnded")("ComputerLinkEnded", { message: Schema.NonEmptyString }) {}

/** Which computer the process is, and how it reaches the instance. */
export interface LinkOptions {
  readonly origin: ServerOrigin;
  readonly token: Redacted.Redacted<string>;
  readonly id: ComputerId;
  readonly name: ComputerName;
  /** The version of this `@usine/server`. */
  readonly version: string;
}

const encodeFrame = Schema.encodeEffect(ComputerFrame);
const decodeFrame = Schema.decodeEffect(InstanceFrame);

const FIRST_RETRY_MILLIS = 1_000;
const LAST_RETRY_MILLIS = 30_000;

const endedMessage = {
  replaced: "Another usine process connected as this computer, so this one stopped.",
  removed:
    "A member removed this computer from the instance. Start usine computer again to add it back.",
} as const;

/** Fails when the instance ends the link for good; every other message is the link's own. */
const ending = (message: InstanceMessage) => {
  switch (message._tag) {
    case "ProtocolMismatch":
      return Effect.fail(ComputerLinkEnded.make({ message: message.message }));
    case "LinkEnded":
      return Effect.fail(ComputerLinkEnded.make({ message: endedMessage[message.reason] }));
    default:
      return Effect.void;
  }
};

/**
 * Opens the link once and runs the turns that the instance sends, until the link closes, which
 * stops them. `welcomed` runs when the instance accepts the computer.
 */
const converse = Effect.fn("ComputerLink.connect")(function* (
  options: LinkOptions,
  place: TurnPlace,
  welcomed: Effect.Effect<void>,
) {
  yield* Effect.annotateCurrentSpan({ origin: options.origin, computer: options.id });
  const socket = yield* Socket.makeWebSocket(
    new URL(LINK_PATH, options.origin.replace(/^http/u, "ws")).href,
    { headers: { authorization: `Bearer ${Redacted.value(options.token)}` } },
  );
  const pull = yield* Socket.readerString(socket);
  const { write } = yield* socket.writer;
  const send = (message: ComputerMessage) =>
    encodeFrame(message).pipe(
      Effect.orDie,
      Effect.flatMap(write),
      Effect.catchTag("SocketError", (error) =>
        Effect.logDebug("A closed link dropped a message", {
          message: message._tag,
          error: error.message,
        }),
      ),
    );
  const harnesses = yield* place.seats.inspect;
  yield* send({
    _tag: "Hello",
    protocol: LINK_PROTOCOL,
    version: options.version,
    computer: options.id,
    name: options.name,
    harnesses,
  });
  const turns = yield* makeTurns(place, send);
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
      yield* welcomed;
    }
    if (message._tag === "CheckHarnesses")
      yield* place.seats.inspect.pipe(
        Effect.flatMap((checked) => send({ _tag: "HarnessesChecked", harnesses: checked })),
        Effect.forkScoped,
      );
  });
  const incoming = Effect.forever(
    Effect.gen(function* () {
      const frames = yield* pull;
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.set(heardAt, now);
      for (const frame of frames) {
        const message = yield* decodeFrame(frame);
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
 */
export const keepLinked = Effect.fnUntraced(function* (
  options: LinkOptions,
  place: TurnPlace,
  instance: Pick<Instance, "refusal">,
) {
  const attempts = yield* Ref.make(0);
  while (true) {
    yield* converse(options, place, Ref.set(attempts, 0)).pipe(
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
    const refusal = yield* instance.refusal;
    if (Option.isSome(refusal))
      return yield* ComputerLinkEnded.make({
        message: `The instance refused this computer: ${refusal.value}`,
      });
    const attempt = yield* Ref.getAndUpdate(attempts, (count) => count + 1);
    const jitter = yield* Random.nextBetween(0.5, 1);
    const delay = Math.min(FIRST_RETRY_MILLIS * 2 ** attempt, LAST_RETRY_MILLIS) * jitter;
    yield* Effect.logInfo("Connecting to the instance again", { seconds: Math.ceil(delay / 1000) });
    yield* Effect.sleep(Duration.millis(delay));
  }
});
