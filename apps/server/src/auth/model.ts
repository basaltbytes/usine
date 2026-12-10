import { AuthError, OperationId, tokenFields } from "@usine/api/auth";
import { GitHubUserId } from "@usine/core/access";
import { type Brand, Data, Effect, Option, Schema } from "effect";

export { AuthError, GitHubUser, Member, OperationId, TokenName } from "@usine/api/auth";
export { GitHubUserId, TokenId } from "@usine/core/access";
/** Identifies the credential of a request: its token ID, or a hash of an instance credential's secret. */
export const CredentialId = Schema.NonEmptyString.pipe(Schema.brand("CredentialId"));
export type CredentialId = typeof CredentialId.Type;
export const TokenHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)).pipe(
  Schema.brand("TokenHash"),
);
export type TokenHash = typeof TokenHash.Type;
/** How a scope edit changes a device token's operation ceiling. */
export type OperationCeilingChange = Data.TaggedEnum<{
  Keep: {};
  Remove: {};
  Replace: { readonly operations: ReadonlyArray<OperationId> };
}>;
export const OperationCeilingChange = Data.taggedEnum<OperationCeilingChange>();
/** Reports whether an operation ceiling admits `operation`; `None` admits every operation. */
export const ceilingAdmits = (
  ceiling: Option.Option<ReadonlyArray<OperationId>>,
  operation: string,
): boolean =>
  Option.match(ceiling, {
    onNone: () => true,
    onSome: (operations) => operations.some((allowed) => allowed === operation),
  });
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
}) {
  recordUse(now: number): InstanceToken {
    return now - this.lastUsedAt < 60_000 ? this : InstanceToken.make({ ...this, lastUsedAt: now });
  }
}
export const authFailure = (message: string, status: AuthError["status"] = 401) =>
  AuthError.make({ status, message });
