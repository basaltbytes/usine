import {
  AccessDenied,
  ComputerNotConnected as ComputerNotConnectedError,
  ComputerNotFound as ComputerNotFoundError,
  StoreFailed,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { OperatorApi } from "@usine/api/operator";
import type { ComputerId } from "@usine/core/computer";
import {
  type ComputerNotConnected,
  type ComputerNotFound,
  Computers,
  type ComputerStoreError,
} from "@usine/orchestrator/computers";
import { computerView } from "@usine/orchestrator/operator/http";
import { Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { memberCaller, requestCaller } from "../auth/caller.ts";
import { RequestFullAccess } from "../auth/full-access.ts";
import { CurrentOperation } from "../operator/failure.ts";

type ComputerFailure = ComputerNotFound | ComputerNotConnected | ComputerStoreError;
type ComputerApiError = ComputerNotFoundError | ComputerNotConnectedError | StoreFailed;

const failure = (error: ComputerFailure): Effect.Effect<never, ComputerApiError> => {
  switch (error._tag) {
    case "ComputerNotFound":
      return Effect.fail(apiError(ComputerNotFoundError, { computer: error.computer }));
    case "ComputerNotConnected":
      return Effect.fail(apiError(ComputerNotConnectedError, { computer: error.computer }));
    case "ComputerStoreError":
      return Effect.fail(apiError(StoreFailed, { store: "computer", operation: error.operation }));
  }
};

/**
 * The member who sends the request, with a browser session or with a token that has all of their
 * access. A turn on a computer can read its files, so a token with less can't act on it.
 */
const fullCaller = Effect.gen(function* () {
  const { member } = yield* memberCaller;
  if (yield* Effect.flatten(RequestFullAccess)) return member;
  const operation = yield* CurrentOperation;
  yield* Effect.logWarning(
    "Computer request refused for a token with less access than its member",
    {
      member: member.id,
      operation,
    },
  );
  return yield* apiError(AccessDenied, {
    reason: "full_access_required",
    permission: "read",
    operation,
    scope: "any",
    project: "",
  });
});

/** The members' computers. An instance in setup mode has none, so it knows no `computer`. */
const computers = (computer: ComputerId) =>
  Effect.flatMap(Effect.serviceOption(Computers), (found) =>
    Effect.fromOption(found).pipe(
      Effect.mapError(() => apiError(ComputerNotFoundError, { computer })),
    ),
  );

/** The handlers of the operator API's `computer` group. */
export const computerHandlers = HttpApiBuilder.group(OperatorApi, "computer", (routes) =>
  routes
    .handle("computers", () =>
      Effect.gen(function* () {
        const service = yield* Effect.serviceOption(Computers);
        const caller = yield* requestCaller;
        if (Option.isNone(service) || Option.isNone(caller)) return { computers: [] };
        const listed = yield* service.value
          .list(caller.value.member.id)
          .pipe(Effect.catch(failure));
        return { computers: listed.map(computerView) };
      }),
    )
    .handle("renameComputer", ({ params, payload }) =>
      Effect.gen(function* () {
        const member = yield* fullCaller;
        const service = yield* computers(params.computer);
        const renamed = yield* service
          .rename(member.id, params.computer, payload.name)
          .pipe(Effect.catch(failure));
        return computerView(renamed);
      }),
    )
    .handle("removeComputer", ({ params }) =>
      Effect.gen(function* () {
        const member = yield* fullCaller;
        const service = yield* computers(params.computer);
        yield* service.remove(member.id, params.computer).pipe(Effect.catch(failure));
      }),
    )
    .handle("checkComputer", ({ params }) =>
      Effect.gen(function* () {
        const member = yield* fullCaller;
        const service = yield* computers(params.computer);
        const checked = yield* service
          .check(member.id, params.computer)
          .pipe(Effect.catch(failure));
        return computerView(checked);
      }),
    ),
);
