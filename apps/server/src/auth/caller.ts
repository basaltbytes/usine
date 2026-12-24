import { AccessDenied } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Effect, Option } from "effect";
import { CurrentOperation } from "../operator/failure.ts";
import { postingActor, RequestAccess } from "./request.ts";

/** The member who sends the request, or `None` for a credential without a member. */
export const requestCaller = Effect.map(RequestAccess, Option.flatMap(postingActor));

/** The member who sends the request; a credential without a member is refused. */
export const memberCaller = Effect.flatMap(requestCaller, (current) =>
  Option.match(current, {
    onNone: () =>
      Effect.gen(function* () {
        const operation = yield* CurrentOperation;
        yield* Effect.logWarning("Request refused for a credential without a member", {
          operation,
        });
        return yield* apiError(AccessDenied, {
          reason: "member_required",
          permission: "read",
          operation,
          scope: "any",
          project: "",
        });
      }),
    onSome: Effect.succeed,
  }),
);
