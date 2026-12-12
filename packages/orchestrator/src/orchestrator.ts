import { FactorySource } from "./factory/source.ts";
import { Context, Effect, Layer, Option } from "effect";
import { CiReconciler } from "./ci/reconciler.ts";
import { PluginSupervisor } from "./plugins/supervisor.ts";

/** Runs the factory's plugins, whose sources produce the trigger events, and the CI reconcile. */
export class Orchestrator extends Context.Service<
  Orchestrator,
  {
    /**
     * Runs every registered plugin and the core's CI reconcile until interrupted. A plugin that
     * fails is reported and started again after a delay; the other plugins, the CI reconcile and
     * the server keep running. Dies when the supervisor or the CI reconcile dies, so that neither
     * stops while the other runs on.
     */
    readonly run: Effect.Effect<never>;
  }
>()("@usine/orchestrator/orchestrator") {
  /** Provides the coordinator over the plugin supervisor and the CI reconcile. */
  static readonly layer = Layer.effect(
    Orchestrator,
    Effect.gen(function* () {
      const supervisor = yield* PluginSupervisor;
      const ci = yield* CiReconciler;
      const source = yield* Effect.serviceOption(FactorySource);
      return {
        run: Effect.raceAllFirst([
          supervisor.run,
          ci.run,
          ...Option.toArray(Option.map(source, (value) => value.run)),
        ]),
      };
    }),
  );
}
