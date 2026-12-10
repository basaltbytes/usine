import { Context, DateTime, Effect, Layer, Option, Ref } from "effect";

/**
 * The time before which the instance sends GitHub no request that a rate limit refused, shared by
 * the GitHub source and the operator's writes to GitHub, and kept across restarts of the source.
 */
export class GitHubRequestBackoff extends Context.Service<
  GitHubRequestBackoff,
  {
    /** Moves the backoff to `until` when it is later. */
    readonly defer: (until: Option.Option<DateTime.Utc>) => Effect.Effect<void>;
    /** The end of the backoff in epoch milliseconds, or 0 before any. */
    readonly until: Effect.Effect<number>;
  }
>()("@usine/orchestrator/plugins/bundled/github/backoff/GitHubRequestBackoff") {
  static readonly layer: Layer.Layer<GitHubRequestBackoff> = Layer.effect(
    GitHubRequestBackoff,
    Effect.map(Ref.make(0), (until) => ({
      defer: (next: Option.Option<DateTime.Utc>) =>
        Option.match(next, {
          onNone: () => Effect.void,
          onSome: (value) =>
            Ref.update(until, (current) => Math.max(current, DateTime.toEpochMillis(value))),
        }),
      until: Ref.get(until),
    })),
  );
}
