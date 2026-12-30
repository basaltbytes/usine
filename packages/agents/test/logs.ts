// The span events are searched whole, with every nested field.
import { inspect } from "node:util";
import { Effect, Logger, References, Tracer, type LogLevel } from "effect";

/** A log record that `collectLogs` captured. */
export interface LogRecord {
  readonly level: LogLevel.LogLevel;
  readonly message: unknown;
  readonly annotations: (typeof References.CurrentLogAnnotations)["Service"];
}

/** Returns the records of `levels` that the returned logger layer collects, in logging order. */
export const collectLogs = (levels: ReadonlyArray<LogLevel.LogLevel>) => {
  const records: Array<LogRecord> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message, fiber }) => {
    if (levels.includes(logLevel))
      records.push({
        level: logLevel,
        message,
        annotations: fiber.getRef(References.CurrentLogAnnotations),
      });
  });
  return { records, logger, layer: Logger.layer([logger]) };
};

/** Returns the fields of each record whose message is `event`, in logging order. */
export const fieldsOf = (
  records: ReadonlyArray<LogRecord>,
  event: string,
): ReadonlyArray<unknown> =>
  records.flatMap(({ message }) =>
    Array.isArray(message) && message[0] === event ? [message[1]] : [],
  );

/** The event of a preflight that accepts a Codex CLI newer than the decoders. */
export const NEWER_CODEX = "The installed Codex CLI is newer than the release of usine's decoders";

/** Collects the warnings of an effect that `record` runs, and the span events that they become. */
export const observeWarnings = () => {
  const { records, logger } = collectLogs(["Warn"]);
  const spans: Array<Tracer.Span> = [];
  const record = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const native = yield* Effect.tracer;
      const recording = Tracer.make({
        span: (options) => {
          const span = native.span(options);
          spans.push(span);
          return span;
        },
      });
      return yield* effect.pipe(
        Effect.provide(Logger.layer([logger, Logger.tracerLogger])),
        Effect.withTracer(recording),
      );
    });
  return {
    record,
    messages: () => records.map(({ message }) => message),
    /** The text of every span event, with all nested fields. */
    spanEvents: () =>
      inspect(
        spans.map((span) => ("events" in span ? span.events : [])),
        { depth: Infinity, maxStringLength: Infinity, maxArrayLength: Infinity },
      ),
  };
};
