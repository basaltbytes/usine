import { StepOutputStore } from "@usine/engine/step-outputs";
import { Context, DateTime, Duration, Effect, Layer, Option, Schedule } from "effect";
import { CurrentInstance } from "./current-instance/current-instance.ts";

/** How often usine deletes the step output bodies that `settings.output_retention_days` expires. */
const PRUNE_INTERVAL = Duration.hours(1);

/**
 * Deletes the bodies of step outputs whose Item closed or merged more than
 * `settings.output_retention_days` ago, at startup and every hour. Without the setting, every body
 * stays.
 */
export class OutputRetention extends Context.Service<
  OutputRetention,
  {
    /**
     * Prunes the bodies that the current setting expires now. Returns how many it deleted: 0 when
     * the setting is unset, and 0 after it logs a store failure, which the next pass retries.
     */
    readonly prune: Effect.Effect<number>;
  }
>()("@usine/orchestrator/output-retention/OutputRetention") {
  static readonly layer: Layer.Layer<OutputRetention, never, CurrentInstance | StepOutputStore> =
    Layer.effect(
      OutputRetention,
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const store = yield* StepOutputStore;
        const prune = Effect.gen(function* () {
          const { config } = yield* instances.get;
          const days = config.settings.outputRetentionDays;
          if (Option.isNone(days)) {
            yield* Effect.logDebug("Output retention is unset; every step output body stays");
            return 0;
          }
          const now = yield* DateTime.now;
          const closedBefore = DateTime.subtract(now, { days: days.value });
          yield* Effect.annotateCurrentSpan({ retentionDays: days.value });
          return yield* store.prune(closedBefore).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not prune step output bodies; the next pass tries again", {
                retentionDays: days.value,
                errorTag: error._tag,
                operation: error.operation,
              }).pipe(Effect.as(0)),
            ),
          );
        }).pipe(Effect.withSpan("OutputRetention.prune"));
        yield* prune.pipe(Effect.repeat(Schedule.spaced(PRUNE_INTERVAL)), Effect.forkScoped);
        return OutputRetention.of({ prune });
      }),
    );
}
