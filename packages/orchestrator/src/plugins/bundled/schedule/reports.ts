import { Context, Effect, Layer, Option, Ref } from "effect";
import type { ScheduleCycle } from "./triggers.ts";

/**
 * What the schedule source's cycles leave for the operator's views, which outlive the plugin's
 * layer: the last completed cycle.
 */
export class ScheduleReports extends Context.Service<
  ScheduleReports,
  {
    /** The last completed cycle, or `None` before the first one in this process. */
    readonly latest: Effect.Effect<Option.Option<ScheduleCycle>>;
    /** Records `cycle` as the last completed cycle. */
    readonly completed: (cycle: ScheduleCycle) => Effect.Effect<void>;
  }
>()("@usine/orchestrator/plugins/bundled/schedule/reports/ScheduleReports") {
  /** Keeps the last cycle in memory. */
  static readonly layer: Layer.Layer<ScheduleReports> = Layer.effect(
    ScheduleReports,
    Effect.map(Ref.make(Option.none<ScheduleCycle>()), (latest) => ({
      latest: Ref.get(latest),
      completed: (cycle: ScheduleCycle) => Ref.set(latest, Option.some(cycle)),
    })),
  );
}
