import { Context, type Deferred, type Effect } from "effect";

/**
 * An optional shutdown latch owned by the host, provided before building an engine runtime.
 * Completing it closes Attempt admission, even during startup recovery. It can't be reopened,
 * so each runtime needs a new one.
 */
export class RunEngineShutdown extends Context.Service<
  RunEngineShutdown,
  Deferred.Deferred<void>
>()("@usine/engine/engine/shutdown/RunEngineShutdown") {}

/**
 * An optional wait owned by the host, provided before building an engine runtime. The runtime then
 * builds without recovering anything, and touches no Attempt until the effect completes: it
 * reattaches, stops, starts, and reconciles nothing, and its effects don't run. Without it, the
 * runtime recovers while it builds.
 */
export class RunEngineHold extends Context.Service<RunEngineHold, Effect.Effect<void>>()(
  "@usine/engine/engine/shutdown/RunEngineHold",
) {}
