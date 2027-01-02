import type { Attempt } from "@usine/core/attempt";
import type { AttemptFailure } from "@usine/core/attempt/failure";
import type { StepCompletion } from "@usine/core/step/result";
import { type Effect, Option, type Result } from "effect";
import type { WorkerLease } from "../step-executor.ts";
import type { Nomination } from "./capacity/capacity.ts";
import type { RunStoreError } from "./error.ts";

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

/** An open Attempt whose parent task stored its result before this process recorded it. */
export type FinishedAttempt = Extract<OpenAttempt, { readonly _tag: "Finished" }>;

/** The Worker slot that a Run holds for its next Attempt. */
export interface HeldSlot {
  readonly lease: WorkerLease;
  /** Reads the open Attempt, whose parent task can stop while the Run waits for the slot. */
  readonly open: Effect.Effect<Option.Option<OpenAttempt>, RunStoreError>;
  readonly nomination: Nomination["_tag"];
}

/** Returns the open Attempt if its parent task is live. */
export const reattaching = (open: Option.Option<OpenAttempt>): Option.Option<Attempt> =>
  Option.flatMap(open, (found) =>
    found._tag === "Live" ? Option.some(found.attempt) : Option.none(),
  );

/** Returns the open Attempt and its stored result if its parent task finished. */
export const finished = (open: Option.Option<OpenAttempt>): Option.Option<FinishedAttempt> =>
  Option.filter(open, (found) => found._tag === "Finished");

/**
 * Returns whether the Run starts a new Attempt, rather than reattaching a live one or recording the
 * stored result of a finished one.
 */
export const startsNewAttempt = (open: Option.Option<OpenAttempt>): boolean =>
  !Option.exists(open, ({ _tag }) => _tag === "Live" || _tag === "Finished");
