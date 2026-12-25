import { Effect, Option } from "effect";
import { HarnessRefusedError, harnessFailure, type SessionOperationError } from "../runtime.ts";

/** A harness's refusal of a request's content. */
export interface ContentRefusal {
  /** The JSON-RPC error code or the HTTP status of the harness's answer. */
  readonly code: number;
  /** The harness's own message. */
  readonly message: string;
}

/** A message without a status that reports a refused credential. */
const UNAUTHORIZED = /^\s*unauthorized\b/iu;
/** OpenAI's error code for a refused API key. */
const INVALID_API_KEY = /\binvalid_api_key\b/u;

/** Whether the text of `message`, apart from any HTTP status, reports a refused credential. */
export const reportsRefusedCredential = (message: string): boolean =>
  UNAUTHORIZED.test(message) || INVALID_API_KEY.test(message);

/**
 * Fails with `HarnessRefusedError` if `refusal` has the harness's refusal of the content of the
 * request that failed with `error`. Fails with `error`, which a new attempt can retry, without a
 * refusal or if its message is blank, reports a refused credential, or reports that the provider
 * has no capacity.
 */
export const failRequest = Effect.fnUntraced(function* (
  error: SessionOperationError,
  refusal: Option.Option<ContentRefusal>,
) {
  const refused = Option.filter(
    refusal,
    ({ message }) =>
      message.trim() !== "" &&
      !reportsRefusedCredential(message) &&
      harnessFailure(error.sessionId, message)._tag !== "AgentCapacityError",
  );
  if (Option.isNone(refused)) return yield* error;
  const { code, message } = refused.value;
  // The error's cause holds the harness's whole answer, so the log selects its fields.
  yield* Effect.logWarning("The harness refused the session's request; a retry can't change it", {
    sessionId: Option.getOrUndefined(error.sessionId),
    operation: error.operation,
    code,
    message,
  });
  return yield* HarnessRefusedError.make({ sessionId: error.sessionId, message, cause: error });
});
