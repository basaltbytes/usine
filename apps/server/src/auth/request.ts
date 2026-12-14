import { PostedWithSession, PostedWithToken, TurnMember } from "@usine/core/conversation";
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
 * The operations of plugins that the request's device token lists, the only ones it may call
 * through the operations route or the MCP tool `callOperation`; `None` for a credential that
 * stands for its member, such as a browser session.
 */
export const RequestPluginOperations = Context.Reference<
  Option.Option<ReadonlyArray<OperationName>>
>("@usine/server/RequestPluginOperations", { defaultValue: Option.none });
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

export const postingActor = ({ credential, member, token }: Access) => {
  if (credential !== "member" || Option.isNone(member) || Option.isNone(token))
    return Option.none();
  const { id, login } = member.value;
  return Option.some({
    member: TurnMember.make({ id, login }),
    credential:
      token.value.kind === "device"
        ? PostedWithToken.make({ tokenId: token.value.id })
        : PostedWithSession.make({}),
  });
};
