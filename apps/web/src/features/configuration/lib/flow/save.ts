import type { ConfigurationRevisionNumber } from "@usine/config/configuration";
import type { LoopName } from "@usine/core/loop";
import {
  ConfigurationInvalidRefusal,
  StaleRevisionRefusal,
} from "@usine/orchestrator/operator/http";
import { Schema } from "effect";
import { rejectionMessage } from "~/lib/api";
import type { FormProblem } from "~/features/configuration/lib/forms";

/** A stored loop as the page read it: its form JSON and the revision of the read. */
type LoopRead = {
  readonly value: Schema.Json;
  readonly number: ConfigurationRevisionNumber;
};

export type LoopSave = {
  readonly loop: LoopName;
  readonly base: LoopRead;
  readonly value: Schema.JsonObject;
};

export type SaveResult =
  | { readonly _tag: "Saved"; readonly loop: LoopName }
  /** Another revision changed the loop after the page read it. */
  | { readonly _tag: "Stale"; readonly loop: LoopName }
  | {
      readonly _tag: "Invalid";
      readonly loop: LoopName;
      readonly message: string;
      readonly problems: ReadonlyArray<FormProblem>;
    }
  | { readonly _tag: "Failed"; readonly loop: LoopName; readonly message: string };

/** Why a save left a loop's draft: every result but `Saved`. */
export type DraftFailure = Exclude<SaveResult, { readonly _tag: "Saved" }>;

/** The configuration store, as a loop save needs it. */
export type LoopStore = {
  /** Replaces the loop with `value`; rejects with the operator API's refusal. */
  readonly replace: (
    loop: LoopName,
    value: Schema.JsonObject,
    expected: ConfigurationRevisionNumber,
  ) => Promise<void>;
  readonly read: (loop: LoopName) => Promise<LoopRead>;
};

const isArray = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value);
const isObject = Schema.is(Schema.JsonObject);

/** Whether two JSON values are equal, ignoring the order of object keys. */
export const sameJson = (left: Schema.Json, right: Schema.Json): boolean => {
  if (isArray(left))
    return (
      isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => {
        const other = right[index];
        return other !== undefined && sameJson(value, other);
      })
    );
  if (isObject(left)) {
    if (!isObject(right)) return false;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => {
        const value = left[key];
        const other = right[key];
        return value !== undefined && other !== undefined && sameJson(value, other);
      })
    );
  }
  return left === right;
};

/** Returns the result of a save that the store rejected with `error`. */
const refusal = (loop: LoopName, error: Error): SaveResult => {
  if (Schema.is(StaleRevisionRefusal)(error)) return { _tag: "Stale", loop };
  const name: string = loop;
  if (Schema.is(ConfigurationInvalidRefusal)(error))
    return {
      _tag: "Invalid",
      loop,
      message: error.message,
      problems: error.problems.filter(
        ({ entity }) => entity.kind === "loop" && entity.identifier === name,
      ),
    };
  return { _tag: "Failed", loop, message: rejectionMessage(error) };
};

const write = (
  store: LoopStore,
  { loop, value }: LoopSave,
  expected: ConfigurationRevisionNumber,
): Promise<SaveResult> =>
  store.replace(loop, value, expected).then(
    (): SaveResult => ({ _tag: "Saved", loop }),
    (error) => refusal(loop, error),
  );

// The revision number counts every change to the configuration. When no revision since the read
// changed this loop, the write against the current revision replaces what the page read.
const retry = (store: LoopStore, save: LoopSave): Promise<SaveResult> =>
  store.read(save.loop).then(
    (current) =>
      sameJson(current.value, save.base.value)
        ? write(store, save, current.number)
        : { _tag: "Stale", loop: save.loop },
    (error) => refusal(save.loop, error),
  );

const saveLoop = (save: LoopSave, store: LoopStore): Promise<SaveResult> =>
  write(store, save, save.base.number).then((result) =>
    result._tag === "Stale" ? retry(store, save) : result,
  );

/**
 * Saves `saves` one after the other, each with the revision that its read returned. A loop that a
 * later revision changed comes back `Stale` and isn't written; the others are still saved.
 */
export const saveLoops = (
  saves: ReadonlyArray<LoopSave>,
  store: LoopStore,
): Promise<ReadonlyArray<SaveResult>> =>
  saves.reduce<Promise<ReadonlyArray<SaveResult>>>(
    async (done, save) => [...(await done), await saveLoop(save, store)],
    Promise.resolve([]),
  );
