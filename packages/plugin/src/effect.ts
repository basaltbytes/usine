import type {
  BindingContext,
  BoundEffect,
  EffectContext,
  EffectMoment,
  EffectName,
  EffectRefusedError,
} from "@usine/core/effect";
import type { StreamName } from "@usine/core/plugin";
import { Context, type Effect, Layer, type Option, type Result, type Schema } from "effect";

export {
  type BindingContext,
  BoundEffect,
  DeclaredEffect,
  EffectName,
  EffectMoment,
  EffectKey,
  LOOP_MOMENTS as EFFECT_MOMENTS,
  CLOSING_MOMENTS,
  type EffectContext,
  type EffectHandoff,
  EffectRefusedError,
  runValues,
} from "@usine/core/effect";

export interface EffectSpec<Args = unknown> {
  readonly name: EffectName;
  readonly args: Schema.Codec<Args, Schema.Json>;
  readonly moments: ReadonlyArray<EffectMoment>;
  readonly streams: "any" | ReadonlyArray<StreamName>;
  readonly templated: boolean;
  readonly idempotent: boolean;
  readonly revertible: boolean;
  readonly instructions: Option.Option<string>;
}
export interface EffectLoopFacts {
  readonly stream: StreamName;
  readonly moments: ReadonlyArray<EffectMoment>;
  /** The candidate settings, when validating a complete instance. */
  readonly settings: Option.Option<Schema.JsonObject>;
}
export interface EffectArgIssue {
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
}
/** Pure operations available before the supervisor starts a plugin's layer. */
export interface EffectPlan<Args = unknown> {
  check(args: Args, loop: EffectLoopFacts): ReadonlyArray<EffectArgIssue>;
  /** A skipped binding explains why this moment needs no change. */
  bind(
    args: Args,
    context: BindingContext,
  ): Result.Result<BoundEffect, { readonly reason: string }>;
}
export interface EffectDefinition<Args = unknown> extends EffectSpec<Args> {
  readonly plan: EffectPlan<Args>;
}

export interface EffectHandler {
  readonly apply: (
    bound: BoundEffect,
    context: EffectContext,
  ) => Effect.Effect<void, EffectRefusedError>;
  readonly revert: Option.Option<
    (bound: BoundEffect, context: EffectContext) => Effect.Effect<void, EffectRefusedError>
  >;
}
export const EffectHandlers: Context.Reference<ReadonlyMap<EffectName, EffectHandler>> =
  Context.Reference<ReadonlyMap<EffectName, EffectHandler>>("@usine/plugin/effect/EffectHandlers", {
    defaultValue: () => new Map(),
  });
export const effectHandlers = (
  handlers: ReadonlyMap<EffectName, EffectHandler>,
): Layer.Layer<never> => Layer.succeed(EffectHandlers, handlers);
