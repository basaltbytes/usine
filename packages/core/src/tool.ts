import { Effect, Predicate, Schema } from "effect";

export const ToolName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/u),
  Schema.isMaxLength(48),
).pipe(Schema.brand("ToolName"));
export type ToolName = typeof ToolName.Type;

export const ToolEntry = Schema.Union([
  ToolName,
  Schema.Struct({ use: ToolName, with: Schema.JsonObject }),
]);
export type ToolEntry = typeof ToolEntry.Type;

export const toolSelection = (entry: ToolEntry) =>
  Predicate.isString(entry) ? { use: entry, with: {} } : entry;

export const toolFields = {
  tools: Schema.Array(ToolEntry).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  toolBudget: Schema.Int.check(Schema.isGreaterThan(0)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(200)),
    Schema.withConstructorDefault(Effect.succeed(200)),
  ),
};

export const INTERRUPTED_TOOL_ACTION = "usine stopped during this call; it may have applied";
