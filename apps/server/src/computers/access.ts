import { AccessDenied } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { permits } from "@usine/core/access";
import { PostedWithSession } from "@usine/core/conversation";
import { Effect, Equal, Option } from "effect";
import type { Access, Authentication } from "../auth/authentication.ts";
import { RequestAccess } from "../auth/request.ts";

/**
 * Returns the member and the device token that may open a computer's link and read a turn's source.
 *
 * A link runs the member's turns with the access that they were posted with, so a token with less
 * access than its member, such as one with a list of operations, is refused: it would otherwise
 * reach more through the link than on its own.
 */
export const linkAccess = Effect.fn("ComputerLink.access")(function* (
  authentication: Pick<Authentication["Service"], "postingAccess">,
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
  const access = yield* RequestAccess;
  if (Option.isNone(access)) return yield* denied("member_required");
  const { credential, member, token, permissions, operations } = access.value;
  if (credential !== "member" || Option.isNone(member) || Option.isNone(token))
    return yield* denied("member_required");
  if (token.value.kind !== "device") return yield* denied("member_required");
  yield* Effect.annotateCurrentSpan({ member: member.value.id, tokenId: token.value.id });
  const own = yield* authentication.postingAccess(member.value.id, PostedWithSession.make({}));
  const covers = own.permissions.every(({ permission, scope }) =>
    permits(permissions, permission, scope),
  );
  if (Option.isSome(operations) || !covers) return yield* denied("token_ceiling");
  return { member: member.value, token: token.value };
});

/** Whether `current` is still the credential that opened a link with `opened`. */
export const sameToken = (
  current: Access,
  opened: Effect.Success<ReturnType<typeof linkAccess>>["token"],
) =>
  Option.exists(
    current.token,
    ({ id, scopes, operations }) =>
      id === opened.id &&
      Equal.equals(scopes, opened.scopes) &&
      Equal.equals(operations, opened.operations),
  );
