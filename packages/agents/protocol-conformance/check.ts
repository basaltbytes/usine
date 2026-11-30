/**
 * Type check of `src/protocol/codex/codex.ts` against the types that the Codex release in
 * `src/protocol/codex/version.ts` generates, checked in under `./codex/` by
 * `pnpm --filter @usine/agents codex:types`. `tsconfig.conformance.json` compiles it with bundler
 * module resolution, which the generated files need because their imports are extensionless;
 * `pnpm check` fails here if the types drift.
 */
import type { InitializeParams } from "./codex/InitializeParams.ts";
import type { ServerNotification } from "./codex/ServerNotification.ts";
import type { DynamicToolCallParams } from "./codex/v2/DynamicToolCallParams.ts";
import type { DynamicToolCallResponse } from "./codex/v2/DynamicToolCallResponse.ts";
import type { GetAccountParams } from "./codex/v2/GetAccountParams.ts";
import type { GetAccountResponse } from "./codex/v2/GetAccountResponse.ts";
import type { ModelListParams } from "./codex/v2/ModelListParams.ts";
import type { ModelListResponse } from "./codex/v2/ModelListResponse.ts";
import type { ThreadItem } from "./codex/v2/ThreadItem.ts";
import type { ThreadStartParams } from "./codex/v2/ThreadStartParams.ts";
import type { ThreadStartResponse } from "./codex/v2/ThreadStartResponse.ts";
import type { ThreadResumeParams } from "./codex/v2/ThreadResumeParams.ts";
import type { ThreadResumeResponse } from "./codex/v2/ThreadResumeResponse.ts";
import type { TurnInterruptParams } from "./codex/v2/TurnInterruptParams.ts";
import type { TurnStartParams } from "./codex/v2/TurnStartParams.ts";
import type { TurnStartResponse } from "./codex/v2/TurnStartResponse.ts";
import type { TurnSteerParams } from "./codex/v2/TurnSteerParams.ts";
import type { UserInput } from "./codex/v2/UserInput.ts";
import type * as Ours from "../src/protocol/codex/codex.ts";

type Mutable<T> =
  T extends ReadonlyArray<infer E>
    ? Array<Mutable<E>>
    : T extends object
      ? { -readonly [K in keyof T]: Mutable<T[K]> }
      : T;
type Extends<A, B> = [A] extends [B] ? true : false;
type Assert<_T extends true> = never;
/** True if every protocol value of type `P` is valid input to the decoder `S`. */
type Decodes<S extends { readonly Encoded: unknown }, P> = Extends<P, S["Encoded"]>;
type Params<M extends ServerNotification["method"]> = Extract<
  ServerNotification,
  { method: M }
>["params"];
type Item<T extends ThreadItem["type"]> = Extract<ThreadItem, { type: T }>;
type ToolItemType = (typeof Ours.ToolItem.Type)["type"];

export type InitializeParamsConform = Assert<
  Extends<Mutable<Ours.InitializeParams>, InitializeParams>
>;
export type ModelListParamsConform = Assert<
  Extends<Mutable<Ours.ModelListParams>, ModelListParams>
>;
export type ThreadStartParamsConform = Assert<
  Extends<Mutable<Ours.ThreadStartParams>, ThreadStartParams>
>;
export type ThreadResumeParamsConform = Assert<
  Extends<Mutable<Ours.ThreadResumeParams>, ThreadResumeParams>
>;
/** `R` without the items of its saved turns. */
type WithoutTurnItems<R extends { readonly thread: { readonly turns: ReadonlyArray<object> } }> =
  Omit<R, "thread"> & {
    readonly thread: Omit<R["thread"], "turns"> & {
      readonly turns: ReadonlyArray<Omit<R["thread"]["turns"][number], "items">>;
    };
  };
// Saved turn items decode as any JSON value, like `ItemNotification.item` below.
export type ThreadResumeResponseConform = Assert<
  Extends<
    WithoutTurnItems<ThreadResumeResponse>,
    WithoutTurnItems<typeof Ours.ThreadResumeResponse.Encoded>
  >
>;
export type TurnStartParamsConform = Assert<
  Extends<Mutable<Ours.TurnStartParams>, TurnStartParams>
>;
export type TurnSteerParamsConform = Assert<
  Extends<Mutable<Ours.TurnSteerParams>, TurnSteerParams>
>;
export type TurnInterruptParamsConform = Assert<
  Extends<Mutable<Ours.TurnInterruptParams>, TurnInterruptParams>
>;
export type DynamicToolCallResponseConform = Assert<
  Extends<Mutable<Ours.DynamicToolCallResponse>, DynamicToolCallResponse>
>;
export type GetAccountParamsConform = Assert<
  Extends<Mutable<Ours.GetAccountParams>, GetAccountParams>
>;

// `arguments` decodes as any JSON value, like `ItemNotification.item` below.
export type DynamicToolCallParamsConform = Assert<
  Extends<
    Omit<DynamicToolCallParams, "arguments">,
    Omit<typeof Ours.DynamicToolCallParams.Encoded, "arguments">
  >
>;
export type AccountResponseConform = Assert<
  Decodes<typeof Ours.AccountResponse, GetAccountResponse>
>;
export type AccountUpdatedConform = Assert<
  Decodes<typeof Ours.AccountUpdated, Params<"account/updated">>
>;
export type ModelListResponseConform = Assert<
  Decodes<typeof Ours.ModelListResponse, ModelListResponse>
>;
export type ThreadStartResponseConform = Assert<
  Decodes<typeof Ours.ThreadStartResponse, ThreadStartResponse>
>;
export type TurnStartResponseConform = Assert<
  Decodes<typeof Ours.TurnStartResponse, TurnStartResponse>
>;
// `item` decodes as any JSON value, so the item decoders below check its types. The generated
// `JsonValue` in some items allows `undefined` object values, which JSON can't carry.
export type ItemNotificationConform = Assert<
  Extends<
    Omit<Params<"item/started"> | Params<"item/completed">, "item">,
    Omit<typeof Ours.ItemNotification.Encoded, "item">
  >
>;
export type UserMessageItemConform = Assert<
  Decodes<typeof Ours.UserMessageItem, Item<"userMessage">>
>;
export type UserTextInputConform = Assert<
  Decodes<typeof Ours.UserTextInput, Extract<UserInput, { type: "text" }>>
>;
export type AgentMessageItemConform = Assert<
  Decodes<typeof Ours.AgentMessageItem, Item<"agentMessage">>
>;
export type ToolItemTypesConform = Assert<Extends<ToolItemType, ThreadItem["type"]>>;
export type ToolItemConform = Assert<Decodes<typeof Ours.ToolItem, Item<ToolItemType>>>;
export type TurnCompletedConform = Assert<
  Decodes<typeof Ours.TurnCompleted, Params<"turn/completed">>
>;
export type ErrorNotificationConform = Assert<
  Decodes<typeof Ours.ErrorNotification, Params<"error">>
>;
export type ModelItemTypesConform = Assert<
  Extends<typeof Ours.ModelItemType.Type, ThreadItem["type"]>
>;
export type RateLimitsUpdatedConform = Assert<
  Decodes<typeof Ours.RateLimitsUpdated, Params<"account/rateLimits/updated">>
>;
export type CodexTokenUsageConform = Assert<
  Decodes<typeof Ours.CodexTokenUsage, Params<"thread/tokenUsage/updated">>
>;
