import { type Brand, Context, Effect, Schema } from "effect";
import type {
  AccessDenied,
  PersonalIdentityOnly,
  PostingCredentialRevoked,
  StoreFailed,
  Unauthenticated,
} from "@usine/api/errors";

/**
 * The stream's credential is still valid, but its permissions or operation ceiling changed since it
 * opened, so every read the stream's client holds may now answer differently.
 */
export class PermissionsChanged extends Schema.TaggedError<
  PermissionsChanged,
  Brand.Brand<"@usine/server/changes/access/PermissionsChanged">
>()("PermissionsChanged", {}) {}

/** Why a stream's credential no longer reads changes. */
export type ChangeAccessRefusal =
  | Unauthenticated
  | StoreFailed
  | PersonalIdentityOnly
  | PostingCredentialRevoked
  | AccessDenied;

/**
 * Revalidates a stream's original credentials, permission set, and operation ceiling before a
 * notice is sent.
 */
export const ChangeAccess = Context.Reference<
  Effect.Effect<void, ChangeAccessRefusal | PermissionsChanged>
>("@usine/server/ChangeAccess", { defaultValue: () => Effect.void });
