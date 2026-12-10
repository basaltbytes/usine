import * as AttemptChannel from "@usine/core/attempt/channel";
import { StepCompletion } from "@usine/core/step/result";
import { Effect, Schema } from "effect";

/**
 * Returns `value` with `scrub` applied to its JSON form, decoded again, or `value` itself when
 * `scrub` changes nothing. A token is letters, digits, and underscores, so replacing it in the
 * JSON form keeps the JSON valid. Dies if the scrubbed form doesn't decode, so no value with a
 * token is kept.
 */
const scrubbedWith = <A>(codec: Schema.Codec<A, string>) => {
  const encode = Schema.encodeEffect(codec);
  const decode = Schema.decodeEffect(codec);
  return (value: A, scrub: (text: string) => string) =>
    encode(value).pipe(
      Effect.flatMap((json) => {
        const clean = scrub(json);
        return clean === json
          ? Effect.succeed({ value, scrubbed: false })
          : decode(clean).pipe(Effect.map((decoded) => ({ value: decoded, scrubbed: true })));
      }),
      Effect.orDie,
    );
};

const scrubEnvelope = scrubbedWith(Schema.fromJsonString(AttemptChannel.Envelope));
const scrubCompletion = scrubbedWith(Schema.fromJsonString(StepCompletion));

/**
 * Returns `io` with `scrub`, which replaces the Attempt's tokens, applied to each transcript
 * envelope before it is appended, so that a token that a command printed is never stored.
 */
export const scrubbedSink = (
  io: AttemptChannel.Sink,
  scrub: (text: string) => string,
): AttemptChannel.Sink => ({
  ...io,
  append: Effect.fn("Executor.scrubbedAppend")(function* (direction, envelope) {
    const { value, scrubbed } = yield* scrubEnvelope(envelope, scrub);
    if (scrubbed)
      yield* Effect.logWarning("Removed the Attempt's token from a transcript event", {
        attemptId: envelope.attemptId,
        direction,
        sequence: envelope.sequence,
      });
    return yield* io.append(direction, value);
  }),
});

/** Returns `completion` with `scrub` applied to its result message, facts, and step outputs. */
export const scrubbedCompletion = Effect.fn("Executor.scrubbedCompletion")(function* (
  completion: StepCompletion,
  scrub: (text: string) => string,
) {
  const { value, scrubbed } = yield* scrubCompletion(completion, scrub);
  if (scrubbed) yield* Effect.logWarning("Removed the Attempt's token from its result");
  return value;
});
