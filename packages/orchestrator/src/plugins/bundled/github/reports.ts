import { Context, type DateTime, Effect, Layer, Option, Ref } from "effect";
import type { PollCycle } from "./polling/cycle.ts";

/**
 * What the GitHub source's cycles leave for the operator's views, which outlive the plugin's
 * layer: the last completed poll cycle and the time of the last refresh hint. The overview reads
 * the token failure from the cycle until #1644 replaces it.
 */
export class GitHubPollReports extends Context.Service<
  GitHubPollReports,
  {
    /** The last completed cycle, or `None` before the first one in this process. */
    readonly latest: Effect.Effect<Option.Option<PollCycle>>;
    /** When the source last received a refresh hint in this process. */
    readonly lastHint: Effect.Effect<Option.Option<DateTime.Utc>>;
    /** Records `cycle` as the last completed cycle. */
    readonly completed: (cycle: PollCycle) => Effect.Effect<void>;
    /** Records that the source received a refresh hint at `at`. */
    readonly hinted: (at: DateTime.Utc) => Effect.Effect<void>;
  }
>()("@usine/orchestrator/plugins/bundled/github/reports/GitHubPollReports") {
  /** Keeps the reports in memory. */
  static readonly layer: Layer.Layer<GitHubPollReports> = Layer.effect(
    GitHubPollReports,
    Effect.gen(function* () {
      const latest = yield* Ref.make(Option.none<PollCycle>());
      const lastHint = yield* Ref.make(Option.none<DateTime.Utc>());
      return {
        latest: Ref.get(latest),
        lastHint: Ref.get(lastHint),
        completed: (cycle) => Ref.set(latest, Option.some(cycle)),
        hinted: (at) => Ref.set(lastHint, Option.some(at)),
      };
    }),
  );
}
