import { Effect, Option } from "effect";
import { HarnessRefusedError, harnessFailure, type SessionOperationError } from "../runtime.ts";

/**
 * Fails with `HarnessRefusedError` if `refusal` has the message with which the harness refused the
 * content of the request that failed with `error`. Fails with `error`, which a new attempt can
 * retry, without a refusal or if its message is blank or reports that the provider has no capacity.
 */
export const failRequest = Effect.fnUntraced(function* (
  error: SessionOperationError,
  refusal: Option.Option<string>,
) {
  const message = Option.filter(
    refusal,
    (text) =>
      text.trim() !== "" && harnessFailure(error.sessionId, text)._tag !== "AgentCapacityError",
  );
  if (Option.isNone(message)) return yield* error;
  yield* Effect.logWarning("The harness refused the session's request; a retry can't change it", {
    sessionId: Option.getOrUndefined(error.sessionId),
    operation: error.operation,
    message: message.value,
    cause: error,
  });
  return yield* HarnessRefusedError.make({
    sessionId: error.sessionId,
    message: message.value,
    cause: error,
  });
});
