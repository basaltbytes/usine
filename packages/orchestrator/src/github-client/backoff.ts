import { GitHubRateLimitError } from "@usine/github/github-app";
import { Clock, Context, DateTime, Duration, Effect, Layer, Option, Ref, Schema } from "effect";

const isRateLimit = Schema.is(GitHubRateLimitError);

/**
 * The time before which the instance sends GitHub no request, after GitHub refused one with a rate
 * limit or asked for a later poll. One deadline for the instance: the core's requests, such as the
 * CI reconcile, merges and board moves, and the requests of `PluginGitHub` move it and wait for it.
 */
export class GitHubBackoff extends Context.Service<
  GitHubBackoff,
  {
    /** Moves the deadline to `until` when it is later. */
    readonly defer: (until: Option.Option<DateTime.Utc>) => Effect.Effect<void>;
    /** The deadline in epoch milliseconds, or 0 before any. */
    readonly until: Effect.Effect<number>;
    /** Waits until the deadline, including a deadline that moves while it waits. */
    readonly awaitBackoff: Effect.Effect<void>;
    /** Runs `effect`, and moves the deadline to the `retryAt` of a `GitHubRateLimitError`. */
    readonly observe: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("@usine/orchestrator/github-client/backoff/GitHubBackoff") {
  /** Keeps the deadline in memory, for the life of the process. */
  static readonly layer: Layer.Layer<GitHubBackoff> = Layer.effect(
    GitHubBackoff,
    Effect.gen(function* () {
      const deadline = yield* Ref.make(0);
      const defer = (next: Option.Option<DateTime.Utc>) =>
        Option.match(next, {
          onNone: () => Effect.void,
          onSome: (value) =>
            Ref.update(deadline, (current) => Math.max(current, DateTime.toEpochMillis(value))),
        });
      const awaitBackoff = Effect.gen(function* () {
        while (true) {
          const until = yield* Ref.get(deadline);
          const now = yield* Clock.currentTimeMillis;
          if (until <= now) return;
          yield* Effect.logInfo("GitHub request backoff delays the next request", {
            sleepMs: until - now,
            until: DateTime.formatIso(DateTime.makeUnsafe(until)),
          });
          yield* Effect.sleep(Duration.millis(until - now));
        }
      });
      const observe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.tapError((error) =>
            isRateLimit(error)
              ? Effect.logWarning("GitHub rate limit reached; the instance's requests wait", {
                  operation: error.operation,
                  retryAt: DateTime.formatIso(error.retryAt),
                }).pipe(Effect.andThen(error.retryAt.pipe(Option.some, defer)))
              : Effect.void,
          ),
        );
      return { defer, until: Ref.get(deadline), awaitBackoff, observe };
    }),
  );
}
