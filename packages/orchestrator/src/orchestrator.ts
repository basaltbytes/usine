import { Context, Effect, Layer } from "effect";
import { PluginSupervisor } from "./plugins/supervisor.ts";

/** Runs the factory's plugins, whose sources produce the trigger events. */
export class Orchestrator extends Context.Service<
  Orchestrator,
  {
    /**
     * Runs every registered plugin until interrupted. A plugin that fails is reported and started
     * again after a delay; the other plugins and the server keep running.
     */
    readonly run: Effect.Effect<never>;
  }
>()("@usine/orchestrator/orchestrator") {
  /** Provides the coordinator over the plugin supervisor. */
  static readonly layer = Layer.effect(
    Orchestrator,
    Effect.map(PluginSupervisor, ({ run }) => ({ run })),
  );
}
