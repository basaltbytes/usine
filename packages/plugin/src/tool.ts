import type { EffectContext } from "@usine/core/effect";
import type { StreamName } from "@usine/core/plugin";
import type { ToolName } from "@usine/core/tool";
import { type Brand, Context, type Effect, Layer, type Option, Schema } from "effect";

export { ToolName } from "@usine/core/tool";

export const ToolCallId = Schema.NonEmptyString.pipe(Schema.brand("ToolCallId"));
export type ToolCallId = typeof ToolCallId.Type;

export interface ToolSpec<Args = unknown, Result = unknown, Bounds = unknown> {
  readonly name: ToolName;
  readonly description: string;
  readonly parameters: Schema.Codec<Args, Schema.JsonObject>;
  readonly result: Schema.Codec<Result, Schema.Json>;
  /** Whether a call changes external state. */
  readonly acts: boolean;
  readonly streams: "any" | ReadonlyArray<StreamName>;
  readonly bounds: Option.Option<Schema.Codec<Bounds, Schema.JsonObject>>;
}

export interface ToolContext<Bounds = unknown> extends Pick<
  EffectContext,
  "run" | "item" | "workRepository"
> {
  readonly callId: ToolCallId;
  readonly harnessCallId: Option.Option<string>;
  readonly payload: Schema.JsonObject;
  /** Enforce these restrictions before reading or changing external state. */
  readonly bounds: Option.Option<Bounds>;
}

export class ToolRefusedError extends Schema.TaggedError<
  ToolRefusedError,
  Brand.Brand<"ToolRefusedError">
>()("ToolRefusedError", { message: Schema.NonEmptyString }) {}

export interface ToolHandler<Args = unknown, Result = unknown, Bounds = unknown> {
  /** Stop any external work on interruption. Only return data the model may read. */
  call(args: Args, context: ToolContext<Bounds>): Effect.Effect<Result, ToolRefusedError>;
}

export const ToolHandlers: Context.Reference<ReadonlyMap<ToolName, ToolHandler>> =
  Context.Reference<ReadonlyMap<ToolName, ToolHandler>>("@usine/plugin/tool/ToolHandlers", {
    defaultValue: () => new Map(),
  });
export const toolHandlers = (handlers: ReadonlyMap<ToolName, ToolHandler>): Layer.Layer<never> =>
  Layer.succeed(ToolHandlers, handlers);
