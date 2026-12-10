import { ChangeBus } from "@usine/core/changes";
import { InstanceScope } from "@usine/core/access";
import {
  type Brand,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Schema,
  SynchronizedRef,
} from "effect";

/** Why the personal identity's GitHub token can't be used, and since when. */
export class TokenUnavailability extends Schema.Class<
  TokenUnavailability,
  Brand.Brand<"@usine/orchestrator/github-client/token/TokenUnavailability">
>("@usine/orchestrator/TokenUnavailability")({
  /** Why the token can't be used and how to fix it, from the last request that it failed. */
  message: Schema.String,
  /** When the first request of the requests in a row that it failed ended. */
  since: Schema.DateTimeUtc,
}) {}

/**
 * Whether the personal identity's GitHub token can be used, as the last request sent with the
 * instance's identity found: Needs attention shows one entry while it can't.
 */
export class GitHubTokenRecord extends Context.Service<
  GitHubTokenRecord,
  {
    /** The token's failure, or `None` while the last request got a token. */
    readonly current: Effect.Effect<Option.Option<TokenUnavailability>>;
    /** Records that a request couldn't get a token, for the reason `message`. */
    readonly unavailable: (message: string) => Effect.Effect<void>;
    /** Records that a request got a token, which clears the failure. */
    readonly available: Effect.Effect<void>;
  }
>()("@usine/orchestrator/github-client/token/GitHubTokenRecord") {
  /** Keeps the record in memory, and tells the operator's views when it starts or ends. */
  static readonly layer: Layer.Layer<GitHubTokenRecord> = Layer.effect(
    GitHubTokenRecord,
    Effect.gen(function* () {
      const bus = yield* ChangeBus;
      const record = yield* SynchronizedRef.make(Option.none<TokenUnavailability>());
      const attention = bus.publish([
        { audience: InstanceScope.make(), target: { kind: "attention", id: "instance" } },
      ]);
      const unavailable = Effect.fn("GitHubTokenRecord.unavailable")(function* (message: string) {
        const now = yield* DateTime.now;
        const before = yield* SynchronizedRef.getAndUpdate(record, (current) =>
          Option.some(
            TokenUnavailability.make({
              message,
              since: Option.match(current, { onNone: () => now, onSome: ({ since }) => since }),
            }),
          ),
        );
        if (Option.isNone(before)) {
          yield* Effect.logWarning(
            "A GitHub request failed because the GitHub token can't be used; Needs attention shows it",
            { message },
          );
        }
        if (!Option.exists(before, (value) => value.message === message)) yield* attention;
      });
      const available = Effect.gen(function* () {
        const before = yield* SynchronizedRef.getAndSet(record, Option.none());
        if (Option.isNone(before)) return;
        yield* Effect.logInfo("A GitHub request got a token again", {
          since: DateTime.formatIso(before.value.since),
        });
        yield* attention;
      }).pipe(Effect.withSpan("GitHubTokenRecord.available"));
      return { current: SynchronizedRef.get(record), unavailable, available };
    }),
  );

  /** A record that no request updates, for an instance that doesn't act on GitHub yet. */
  static readonly idle: Layer.Layer<GitHubTokenRecord> = Layer.succeed(GitHubTokenRecord, {
    current: Effect.succeedNone,
    unavailable: () => Effect.void,
    available: Effect.void,
  });
}
