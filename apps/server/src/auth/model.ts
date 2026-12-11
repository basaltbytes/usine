import { OperationId, tokenFields } from "@usine/api/auth";
import { GitHubUserId } from "@usine/core/access";
import { OperationName } from "@usine/core/plugin";
import { viewReads } from "@usine/api/operator";
import { type Brand, Data, Effect, Option, Schema } from "effect";

export { GitHubUser, Member, OperationId, TokenName } from "@usine/api/auth";
export { GitHubUserId, TokenId } from "@usine/core/access";
/** Identifies the credential of a request: its token ID, or a hash of an instance credential's secret. */
export const CredentialId = Schema.NonEmptyString.pipe(Schema.brand("CredentialId"));
export type CredentialId = typeof CredentialId.Type;
export const TokenHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)).pipe(
  Schema.brand("TokenHash"),
);
export type TokenHash = typeof TokenHash.Type;
/** How a scope edit changes the plugin operations that a device token lists. */
export type PluginOperationsChange = Data.TaggedEnum<{
  Keep: {};
  Replace: { readonly operations: ReadonlyArray<OperationName> };
}>;
export const PluginOperationsChange = Data.taggedEnum<PluginOperationsChange>();
/** How a scope edit changes a device token's operation ceiling. */
export type OperationCeilingChange = Data.TaggedEnum<{
  Keep: {};
  Remove: {};
  Replace: { readonly operations: ReadonlyArray<OperationId> };
}>;
export const OperationCeilingChange = Data.taggedEnum<OperationCeilingChange>();
const replacedRead = (operation: string): string | undefined =>
  Object.hasOwn(viewReads, operation)
    ? // SAFETY: `Object.hasOwn` checked that `operation` is a key of `viewReads`.
      viewReads[operation as keyof typeof viewReads]
    : undefined;
/**
 * Reports whether an operation ceiling admits `operation`; `None` admits every operation. A
 * ceiling that lists the `operator` read a view replaces also admits the view.
 */
export const ceilingAdmits = (
  ceiling: Option.Option<ReadonlyArray<OperationId>>,
  operation: string,
): boolean =>
  Option.match(ceiling, {
    onNone: () => true,
    onSome: (operations) => {
      const read = replacedRead(operation);
      return operations.some((allowed) => allowed === operation || allowed === read);
    },
  });
/**
 * Reports whether a credential's plugin operations admit `operation`: `None`, a credential that
 * stands for its member, admits every operation; a device token's list admits the ones it holds.
 */
export const listsPluginOperation = (
  listed: Option.Option<ReadonlyArray<OperationName>>,
  operation: OperationName,
): boolean =>
  Option.match(listed, { onNone: () => true, onSome: (names) => names.includes(operation) });
/** A device token without an expiry stores this `expiresAt`. */
export const NO_EXPIRY = Number.MAX_SAFE_INTEGER;
export class InstanceToken extends Schema.Class<
  InstanceToken,
  Brand.Brand<"@usine/server/auth/model/InstanceToken">
>("InstanceToken")({
  id: tokenFields.id,
  memberId: GitHubUserId,
  name: tokenFields.name,
  hash: TokenHash,
  createdAt: tokenFields.createdAt,
  lastUsedAt: tokenFields.lastUsedAt,
  expiresAt: Schema.Finite,
  scopes: tokenFields.scopes,
  kind: tokenFields.kind,
  /** The operations a device token may call; `None` allows every operation its scopes permit. */
  operations: OperationId.pipe(
    Schema.Array,
    Schema.OptionFromOptionalKey,
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * The plugins' operations that a device token may call through the operations route and the MCP
   * tool `callOperation`; empty for a token stored before the list existed.
   */
  pluginOperations: OperationName.pipe(
    Schema.Array,
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
}) {
  recordUse(now: number): InstanceToken {
    return now - this.lastUsedAt < 60_000 ? this : InstanceToken.make({ ...this, lastUsedAt: now });
  }
}
