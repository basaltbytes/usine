import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { LoopName } from "@usine/core/loop";
import type { Schema } from "effect";
import { useEffect, useState } from "react";
import type { FormProblem } from "~/features/configuration/lib/forms";
import { loopCheckQuery } from "~/features/configuration/queries";

/** The server's check of a loop's form: its problems, and the error of a check that failed. */
type LoopCheck = {
  /** The problems of the last check that answered, which stay while the next one runs. */
  readonly problems: ReadonlyArray<FormProblem>;
  readonly error: Error | null;
};

/**
 * Checks the form `value` of loop `name` on the server, a moment after it last changed, while
 * `enabled`.
 */
export const useLoopCheck = (
  name: LoopName,
  value: Schema.JsonObject,
  enabled: boolean,
): LoopCheck => {
  const [checked, setChecked] = useState(value);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Debounce validation requests to the server with a browser timer.
  useEffect(() => {
    const timer = setTimeout(() => setChecked(value), 350);
    return () => clearTimeout(timer);
  }, [value]);
  const check = useQuery({
    ...loopCheckQuery({ name, value: checked }),
    enabled,
    placeholderData: keepPreviousData,
  });
  return { problems: check.data?.problems ?? [], error: check.error };
};
