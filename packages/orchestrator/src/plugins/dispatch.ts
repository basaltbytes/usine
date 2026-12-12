import { PluginName } from "@usine/core/plugin";
import { type EffectName, type EffectHandler, EffectRefusedError } from "@usine/plugin/effect";
import {
  type ToolName,
  type ToolSpec,
  type ToolHandler,
  ToolRefusedError,
} from "@usine/plugin/tool";
import { type Cause, Deferred, Duration, Effect, Option, Schema } from "effect";
import type { AnyPlugin } from "./registry.ts";
import type { RunningPlugin, SourceHandlerError } from "./supervisor.ts";

export interface PluginDispatch {
  readonly settled: (name: PluginName) => Effect.Effect<void>;
  readonly effect: <A>(
    name: EffectName,
    call: (handler: EffectHandler) => Effect.Effect<A, EffectRefusedError>,
  ) => Effect.Effect<A, EffectRefusedError>;
  readonly tool: <A>(
    spec: Pick<ToolSpec, "name" | "acts">,
    call: (handler: ToolHandler) => Effect.Effect<A, ToolRefusedError>,
  ) => Effect.Effect<A, ToolRefusedError>;
}

export const pluginDispatch = Effect.fn("PluginSupervisor.dispatch")(function* (
  plugins: ReadonlyArray<AnyPlugin>,
  running: (plugin: PluginName) => Option.Option<RunningPlugin>,
  supervise: <A, E>(
    owner: PluginName,
    kind: "effect" | "tool",
    call: Effect.Effect<A, E>,
    isAnswer: (error: E) => boolean,
    bound: Duration.Duration,
    describeFailure?: (cause: Cause.Cause<unknown>) => string,
  ) => Effect.Effect<A, E | SourceHandlerError>,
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

  const resolve = <H, E>(
    name: EffectName | ToolName,
    kind: "effect" | "tool",
    select: (plugin: RunningPlugin) => H | undefined,
    unavailable: (message: string) => E,
  ) => {
    const owner = PluginName.make(name.split(".")[0] ?? "");
    const handler = Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ plugin: owner, [kind]: name });
      const ready = starts.get(owner);
      if (ready !== undefined)
        yield* Deferred.await(ready).pipe(Effect.timeoutOption("60 seconds"));
      const found = Option.flatMap(running(owner), (plugin) =>
        Option.fromUndefinedOr(select(plugin)),
      );
      if (Option.isNone(found)) {
        const reason = `The ${owner} plugin isn't running`;
        yield* Effect.logInfo("Refused plugin call", { plugin: owner, [kind]: name, reason });
        return yield* Effect.fail(unavailable(reason));
      }
      return found.value;
    });
    return { owner, handler };
  };

  const effect: PluginDispatch["effect"] = Effect.fn("PluginSupervisor.effect")(
    function* (name, call) {
      const { owner, handler } = resolve(
        name,
        "effect",
        (plugin) => plugin.effects?.get(name),
        (message) => EffectRefusedError.make({ message }),
      );
      const ready = yield* handler;
      return yield* supervise(
        owner,
        "effect",
        Effect.suspend(() => call(ready)),
        Schema.is(EffectRefusedError),
        Duration.seconds(45),
      ).pipe(
        Effect.mapError(({ message }) =>
          EffectRefusedError.make({ message: message || `The ${owner} plugin refused ${name}` }),
        ),
      );
    },
  );

  const tool: PluginDispatch["tool"] = Effect.fn("PluginSupervisor.tool")(function* (
    { name, acts },
    call,
  ) {
    const { owner, handler } = resolve(
      name,
      "tool",
      (plugin) => plugin.tools?.get(name),
      (message) => ToolRefusedError.make({ message }),
    );
    const ready = yield* handler;
    return yield* supervise(
      owner,
      "tool",
      Effect.suspend(() => call(ready)),
      Schema.is(ToolRefusedError),
      Duration.seconds(30),
      () => `The ${owner} plugin failed in its tool handler`,
    ).pipe(
      Effect.catchTag("SourceHandlerError", (error) =>
        Effect.fail(
          ToolRefusedError.make({
            message:
              error.reason === "timeout"
                ? `${name} timed out after 30 seconds${acts ? "; it may have applied" : ""}`
                : `${name} failed internally`,
          }),
        ),
      ),
    );
  });
  return { settled, effect, tool };
});
