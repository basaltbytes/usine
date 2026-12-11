import { RequestInvalid } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Operator, type OperatorError } from "@usine/orchestrator/operator";
import { type ApiErrorOf, toApiError } from "@usine/orchestrator/operator/http";
import { Context, Effect, type Schema } from "effect";
import { HttpApiError } from "effect/http-api";

/**
 * The operation ID of the request that the operator API serves, such as `operator.approve`. The
 * operator policy provides it, so that `access.denied` names the operation that a handler refused.
 */
export const CurrentOperation = Context.Reference<string>(
  "@usine/server/operator/failure/CurrentOperation",
  { defaultValue: () => "" },
);

/** Logs GitHub's unreadable answer, which the API error of `error` leaves out. */
const logUnansweredDetail = (error: OperatorError) =>
  error._tag === "InvalidGitHubResponseError"
    ? Effect.logWarning("GitHub answered with a response that usine can't read", {
        githubOperation: error.operation,
        detail: error.detail,
      })
    : Effect.void;

/** Fails with the API error of `error`, which names the operation of the current request. */
export const failWithApiError = <E extends OperatorError>(
  error: E,
): Effect.Effect<never, ApiErrorOf<E>> =>
  logUnansweredDetail(error).pipe(
    Effect.andThen(CurrentOperation),
    Effect.flatMap((operation) => Effect.fail(toApiError(error, operation))),
  );

/** Runs `use` on the Operator and maps its failure to the API error that the handlers return. */
export const fromOperator = <A, E extends OperatorError>(
  use: (operator: Operator["Service"]) => Effect.Effect<A, E>,
) => Effect.flatMap(Operator, use).pipe(Effect.catch(failWithApiError<E>));

/** Maps a failure to decode part of a request to the API error that the handlers return. */
export const invalidRequest = <A>(
  decoded: Effect.Effect<A, Schema.SchemaError>,
  part: RequestInvalid["data"]["part"] = "path",
) =>
  decoded.pipe(
    Effect.mapError((error) => apiError(RequestInvalid, { part, issue: error.message })),
  );

/** Returns the part of the request that a request decoding failure of `kind` names. */
const requestPart = (kind: "Params" | "Headers" | "Query" | "Payload") =>
  kind === "Params"
    ? ("path" as const)
    : kind === "Headers"
      ? ("headers" as const)
      : kind === "Query"
        ? ("query" as const)
        : ("body" as const);

/** Whether `error` is a failure to decode the request, not to encode the response. */
// oxlint-disable-next-line usine/no-unknown-parameters -- a policy sees its handler's failures as `unknown`.
export const isRequestDecodingError = (error: unknown): error is HttpApiError.HttpApiSchemaError =>
  HttpApiError.HttpApiSchemaError.is(error) &&
  error.kind !== "Body" &&
  error.kind !== "ResponseHeaders";

/** Returns `request.invalid` for the failure `error` to decode a part of the request. */
export const requestInvalid = (error: HttpApiError.HttpApiSchemaError) =>
  apiError(RequestInvalid, {
    part:
      error.kind === "Params" || error.kind === "Headers" || error.kind === "Query"
        ? requestPart(error.kind)
        : "body",
    issue: error.cause.message,
  });
