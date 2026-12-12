import { PluginName } from "@usine/core/plugin";
import { type EffectName, type EffectHandler, EffectRefusedError } from "@usine/plugin/effect";
import { Deferred, Effect, Option } from "effect";
import type { AnyPlugin } from "./registry.ts";
import type { RunningPlugin } from "./supervisor.ts";

export interface EffectDispatch {
  readonly settled: (name: PluginName) => Effect.Effect<void>;
  readonly effect: <A>(
    name: EffectName,
    call: (handler: EffectHandler) => Effect.Effect<A, EffectRefusedError>,
  ) => Effect.Effect<A, EffectRefusedError>;
}

export const effectDispatch = Effect.fn("PluginSupervisor.effectDispatch")(function* (
  plugins: ReadonlyArray<AnyPlugin>,
  running: (plugin: PluginName) => Option.Option<RunningPlugin>,
  supervise: <A>(
    owner: PluginName,
    call: Effect.Effect<A, EffectRefusedError>,
  ) => Effect.Effect<A, { readonly message: string }>,
) {
  const starts = new Map<PluginName, Deferred.Deferred<void>>();
  for (const plugin of plugins) {
    const ready = yield* Deferred.make<void>();
    starts.set(plugin.name, ready);
  }
  const settled = (name: PluginName) => {
    const started = starts.get(name);
    return started === undefined
      ? Effect.void
      : Deferred.succeed(started, undefined).pipe(Effect.asVoid);
  };
  const effect = Effect.fn("PluginSupervisor.effect")(function* <A>(
    name: EffectName,
    call: (handler: EffectHandler) => Effect.Effect<A, EffectRefusedError>,
  ) {
    const owner = PluginName.make(name.split(".")[0] ?? "");
    yield* Effect.annotateCurrentSpan({ plugin: owner, effect: name });
    const ready = starts.get(owner);
    if (ready !== undefined) yield* Deferred.await(ready).pipe(Effect.timeoutOption("60 seconds"));
    const handler = Option.getOrUndefined(running(owner))?.effects?.get(name);
    if (handler === undefined)
      return yield* EffectRefusedError.make({ message: `The ${owner} plugin isn't running` });
    return yield* supervise(
      owner,
      Effect.suspend(() => call(handler)),
    ).pipe(
      Effect.mapError(({ message }) =>
        EffectRefusedError.make({ message: message || `The ${owner} plugin refused ${name}` }),
      ),
    );
  });
  return { settled, effect };
});
