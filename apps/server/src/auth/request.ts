import type { OperationName } from "@usine/core/plugin";
import { Context, Effect, Option } from "effect";
import type { Access } from "./authentication.ts";
import type { CredentialId, InstanceToken, Member, OperationId } from "./model.ts";

/** The operations the request's device token may call; `None` when it has no operation ceiling. */
export const RequestOperations = Context.Reference<Option.Option<ReadonlyArray<OperationId>>>(
  "@usine/server/RequestOperations",
  { defaultValue: Option.none },
);
/**
 * The operations of plugins that the request's device token lists, which a token with an
 * operation ceiling needs to call one through the operations route, and which the MCP tool
 * `callOperation` admits; empty for other credentials.
 */
export const RequestPluginOperations = Context.Reference<ReadonlyArray<OperationName>>(
  "@usine/server/RequestPluginOperations",
  { defaultValue: () => [] },
);
/** The kind of credential that authenticated the request; `None` outside the auth guard. */
export const RequestCredentialKind = Context.Reference<Option.Option<Access["credential"]>>(
  "@usine/server/RequestCredentialKind",
  { defaultValue: Option.none },
);
/** The member's token that authenticated the request; `None` for other credentials. */
export const RequestToken = Context.Reference<Option.Option<InstanceToken>>(
  "@usine/server/RequestToken",
  { defaultValue: Option.none },
);
/** The member whose credential authenticated the request; `None` for other credentials. */
export const RequestMember = Context.Reference<Option.Option<Member>>(
  "@usine/server/RequestMember",
  { defaultValue: Option.none },
);
/** The credential that authenticated the request; `None` outside the auth guard. */
export const RequestCredential = Context.Reference<Option.Option<CredentialId>>(
  "@usine/server/RequestCredential",
  { defaultValue: Option.none },
);
/** The access of the request's credential; `None` outside the auth guard. */
export const RequestAccess = Context.Reference<Option.Option<Access>>(
  "@usine/server/RequestAccess",
  { defaultValue: Option.none },
);
/** The CSRF token of the request's credential; `None` outside the auth guard. */
export const RequestCsrf = Effect.map(
  RequestAccess,
  Option.map(({ csrf }) => csrf),
);
