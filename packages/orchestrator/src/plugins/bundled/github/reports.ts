import { Context, Effect, Layer, Option, Ref } from "effect";
import type { PollCycle } from "./polling/cycle.ts";

/**
 * What the GitHub source's cycles leave for the operator's views, which outlive the plugin's
 * layer: the last completed poll cycle. The overview reads the token failure from the cycle until
 * #1644 replaces it.
 */
export class GitHubPollReports extends Context.Service<
  GitHubPollReports,
  {
    /** The last completed cycle, or `None` before the first one in this process. */
    readonly latest: Effect.Effect<Option.Option<PollCycle>>;
    /** Records `cycle` as the last completed cycle. */
    readonly completed: (cycle: PollCycle) => Effect.Effect<void>;
  }
>()("@usine/orchestrator/plugins/bundled/github/reports/GitHubPollReports") {
  /** Keeps the reports in memory. */
  static readonly layer: Layer.Layer<GitHubPollReports> = Layer.effect(
    GitHubPollReports,
    Effect.gen(function* () {
      const latest = yield* Ref.make(Option.none<PollCycle>());
      return {
        latest: Ref.get(latest),
        completed: (cycle) => Ref.set(latest, Option.some(cycle)),
      };
    }),
  );
}
