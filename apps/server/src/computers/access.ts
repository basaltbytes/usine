import { AccessDenied } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { permits } from "@usine/core/access";
import { PostedWithSession } from "@usine/core/conversation";
import { permitsSomewhere } from "@usine/orchestrator/operator/http";
import { Effect, Option } from "effect";
import type { Access, Authentication } from "../auth/authentication.ts";
import { listsPluginOperation } from "../auth/model.ts";
import { RequestAccess } from "../auth/request.ts";
import { declaredPluginOperations } from "../auth/tokens/declared.ts";

/**
 * Returns the member whose computer `access` can link: that of a device token with all of its
 * member's current access.
 *
 * A link runs the member's turns with the access that they were posted with. A token with less
 * access than its member would reach more through the link than on its own, so one that lacks a
 * grant, has a list of operations, or doesn't list a plugin's operation that the member can call
 * is refused.
 */
const linkMember = Effect.fn("ComputerLink.member")(function* (
  authentication: Pick<Authentication["Service"], "postingAccess">,
  access: Option.Option<Access>,
  operation: string,
) {
  const denied = (reason: AccessDenied["data"]["reason"]) =>
    Effect.logWarning("Computer link refused", { reason, operation }).pipe(
      Effect.andThen(
        Effect.fail(
          apiError(AccessDenied, {
            reason,
            permission: "read",
            operation,
            scope: "any",
            project: "",
          }),
        ),
      ),
    );
  if (Option.isNone(access)) return yield* denied("member_required");
  const { credential, member, token, permissions, operations, pluginOperations } = access.value;
  if (credential !== "member" || Option.isNone(member) || Option.isNone(token))
    return yield* denied("member_required");
  if (token.value.kind !== "device") return yield* denied("member_required");
  yield* Effect.annotateCurrentSpan({ member: member.value.id, tokenId: token.value.id });
  const own = yield* authentication.postingAccess(member.value.id, PostedWithSession.make({}));
  const declared = yield* declaredPluginOperations;
  const covers =
    Option.isNone(operations) &&
    own.permissions.every(({ permission, scope }) => permits(permissions, permission, scope)) &&
    [...declared].every(
      ([name, permission]) =>
        !permitsSomewhere(own.permissions, permission) ||
        listsPluginOperation(pluginOperations, name),
    );
  if (!covers) return yield* denied("token_ceiling");
  return member.value;
});

/** Returns the member whose computer sends the request, as `linkMember` does. */
export const linkAccess = Effect.fn("ComputerLink.access")(function* (
  authentication: Pick<Authentication["Service"], "postingAccess">,
  operation: string,
) {
  const access = yield* RequestAccess;
  return yield* linkMember(authentication, access, operation);
});

/**
 * Whether the token `secret` could open its link now. A check that can't finish, such as when the
 * store doesn't answer, doesn't admit it: the computer then opens a new link, which checks again.
 */
export const stillAdmitted = (
  authentication: Pick<Authentication["Service"], "authenticate" | "postingAccess">,
  secret: string,
  operation: string,
) =>
  authentication.authenticate(secret).pipe(
    Effect.flatMap((access) => linkMember(authentication, Option.some(access), operation)),
    Effect.as(true),
    Effect.catch(({ code }) =>
      Effect.logWarning("A computer link's token didn't pass its check", { reason: code }).pipe(
        Effect.as(false),
      ),
    ),
  );
