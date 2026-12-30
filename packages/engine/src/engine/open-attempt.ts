import type { Attempt } from "@usine/core/attempt";
import type { AttemptFailure } from "@usine/core/attempt/failure";
import type { StepCompletion } from "@usine/core/step/result";
import { Option, type Result } from "effect";

/**
 * The state of a Run's open Attempt when this process starts driving the Run: a live parent
 * task, a stored result, or neither.
 */
export type OpenAttempt =
  | { readonly _tag: "Live"; readonly attempt: Attempt }
  | {
      readonly _tag: "Finished";
      readonly attempt: Attempt;
      readonly result: Result.Result<StepCompletion, AttemptFailure>;
    }
  | { readonly _tag: "Interrupted"; readonly attempt: Attempt };

/** Returns the open Attempt if its parent task is live. */
export const reattaching = (open: Option.Option<OpenAttempt>): Option.Option<Attempt> =>
  Option.flatMap(open, (found) =>
    found._tag === "Live" ? Option.some(found.attempt) : Option.none(),
  );

/**
 * Returns whether the Run starts a new Attempt, rather than reattaching a live one or recording the
 * stored result of a finished one.
 */
export const startsNewAttempt = (open: Option.Option<OpenAttempt>): boolean =>
  !Option.exists(open, ({ _tag }) => _tag === "Live" || _tag === "Finished");
