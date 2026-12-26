import { Cause } from "effect";

/**
 * The name, such as a tag, and the message of the first failure or defect of `cause`, and the
 * whole cause, as strings: a log line prints them in full, where it prints a nested cause as
 * `[Object]`.
 */
export const causeFields = <E>(cause: Cause.Cause<E>) => {
  const [first] = Cause.prettyErrors(cause);
  return {
    error: first?.name ?? "Empty",
    message: first?.message ?? "",
    cause: Cause.pretty(cause),
  };
};
