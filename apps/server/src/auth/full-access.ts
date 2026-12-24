import { type GitHubUserId, permits } from "@usine/core/access";
import { PostedWithSession } from "@usine/core/conversation";
import { permitsSomewhere } from "@usine/orchestrator/operator/http";
import { Context, Effect, Option } from "effect";
import type { Access, Authentication } from "./authentication.ts";
import { listsPluginOperation } from "./model.ts";
import { declaredPluginOperations } from "./tokens/declared.ts";

/**
 * Whether a credential of `member`, with the grants and ceilings of `given`, has all of that
 * member's current access: each of their grants, no list of operations, and each operation of a
 * loaded plugin that they can call. A browser session always has.
 */
export const hasFullAccess = Effect.fn("Authentication.hasFullAccess")(function* (
  authentication: Pick<Authentication["Service"], "postingAccess">,
  member: GitHubUserId,
  given: Pick<Access, "permissions" | "operations" | "pluginOperations">,
) {
  yield* Effect.annotateCurrentSpan({ member });
  const own = yield* authentication.postingAccess(member, PostedWithSession.make({}));
  const declared = yield* declaredPluginOperations;
  return (
    Option.isNone(given.operations) &&
    own.permissions.every(({ permission, scope }) =>
      permits(given.permissions, permission, scope),
    ) &&
    [...declared].every(
      ([name, permission]) =>
        !permitsSomewhere(own.permissions, permission) ||
        listsPluginOperation(given.pluginOperations, name),
    )
  );
});

/** Whether the request's credential has all of its member's access now; false outside the guard. */
export const RequestFullAccess = Context.Reference<Effect.Effect<boolean>>(
  "@usine/server/RequestFullAccess",
  { defaultValue: () => Effect.succeed(false) },
);

/** What the guard provides as `RequestFullAccess`. A check that can't finish counts as less access. */
export const requestFullAccess = (
  authentication: Pick<Authentication["Service"], "postingAccess">,
  access: Access,
): Effect.Effect<boolean> =>
  Option.match(access.member, {
    onNone: () => Effect.succeed(false),
    onSome: ({ id }) =>
      hasFullAccess(authentication, id, access).pipe(
        Effect.catch(({ code }) =>
          Effect.logWarning("Could not compare a credential's access with its member's", {
            member: id,
            reason: code,
          }).pipe(Effect.as(false)),
        ),
      ),
  });
