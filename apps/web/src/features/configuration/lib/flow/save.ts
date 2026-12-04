import type {
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import {
  ConfigurationInvalidRefusal,
  StaleRevisionRefusal,
} from "@usine/orchestrator/operator/http";
import { Schema } from "effect";
import { rejectionMessage } from "~/lib/api";
import type { FormProblem } from "~/features/configuration/lib/forms";

/**
 * A configuration entity as the store has it: its form JSON, or `null` when there is none, and the
 * revision of the read.
 */
type EntityRead = {
  readonly value: Schema.Json | null;
  readonly number: ConfigurationRevisionNumber;
};

/** A write of one configuration entity that the Flow view changed. */
export type EntitySave = {
  /** The name of this save among the saves sent together. Two saves can have the same `key`. */
  readonly id: string;
  readonly key: ConfigurationEntityKey;
  /**
   * The entity as the page showed it: its value, `null` for none, and the revision of its read. A
   * `null` revision, for a value that the page took from the configuration view, reads the entity
   * again before the write.
   */
  readonly base: {
    readonly value: Schema.Json | null;
    readonly number: ConfigurationRevisionNumber | null;
  };
  /** The new value, or `null` to delete the entity. */
  readonly value: Schema.JsonObject | null;
  /** The `id` of each earlier save that must succeed first; otherwise this one isn't sent. */
  readonly after?: ReadonlyArray<string>;
};

/** The save that a result is of: its `id` and the entity's `key`. */
type Saved = { readonly id: string; readonly key: ConfigurationEntityKey };

export type SaveResult = Saved &
  (
    | { readonly _tag: "Saved" }
    /** Another revision changed the entity after the page read it. */
    | { readonly _tag: "Stale" }
    | {
        readonly _tag: "Invalid";
        readonly message: string;
        readonly problems: ReadonlyArray<FormProblem>;
      }
    | { readonly _tag: "Failed"; readonly message: string }
  );

/** Why a save left a draft: every result but `Saved`. */
export type DraftFailure = Exclude<SaveResult, { readonly _tag: "Saved" }>;

/** The configuration store, as the Flow view's saves need it. */
export type EntityStore = {
  /** Creates or replaces the entity; rejects with the operator API's refusal. */
  readonly replace: (
    key: ConfigurationEntityKey,
    value: Schema.JsonObject,
    expected: ConfigurationRevisionNumber,
  ) => Promise<void>;
  /** Deletes the entity; rejects with the operator API's refusal. */
  readonly remove: (
    key: ConfigurationEntityKey,
    expected: ConfigurationRevisionNumber,
  ) => Promise<void>;
  /** Reads the entity; one that doesn't exist reads as `null` at the current revision. */
  readonly read: (key: ConfigurationEntityKey) => Promise<EntityRead>;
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
const refusal = ({ id, key }: EntitySave, error: Error): SaveResult => {
  if (Schema.is(StaleRevisionRefusal)(error)) return { _tag: "Stale", id, key };
  if (Schema.is(ConfigurationInvalidRefusal)(error))
    return {
      _tag: "Invalid",
      id,
      key,
      message: error.message,
      problems: error.problems.filter(
        ({ entity }) => entity.kind === key.kind && entity.identifier === key.identifier,
      ),
    };
  return { _tag: "Failed", id, key, message: rejectionMessage(error) };
};

const write = (
  store: EntityStore,
  save: EntitySave,
  expected: ConfigurationRevisionNumber,
): Promise<SaveResult> =>
  (save.value === null
    ? store.remove(save.key, expected)
    : store.replace(save.key, save.value, expected)
  ).then(
    (): SaveResult => ({ _tag: "Saved", id: save.id, key: save.key }),
    (error) => refusal(save, error),
  );

// The revision number counts every change to the configuration. When no revision since the read
// changed this entity, the write against the current revision replaces what the page read.
const retry = (store: EntityStore, save: EntitySave): Promise<SaveResult> =>
  store.read(save.key).then(
    (current) =>
      sameJson(current.value, save.base.value)
        ? write(store, save, current.number)
        : { _tag: "Stale", id: save.id, key: save.key },
    (error) => refusal(save, error),
  );

const saveEntity = (save: EntitySave, store: EntityStore): Promise<SaveResult> =>
  save.base.number === null
    ? retry(store, save)
    : write(store, save, save.base.number).then((result) =>
        result._tag === "Stale" ? retry(store, save) : result,
      );

/**
 * Saves `saves` one after the other, each against the revision that its read returned. An entity
 * that a later revision changed comes back `Stale` and isn't written; the others are still saved.
 * A save whose `after` save didn't succeed isn't sent and has no result.
 */
export const saveEntities = (
  saves: ReadonlyArray<EntitySave>,
  store: EntityStore,
): Promise<ReadonlyArray<SaveResult>> =>
  saves.reduce<Promise<ReadonlyArray<SaveResult>>>(async (done, save) => {
    const results = await done;
    const blocked = (save.after ?? []).some(
      (earlier) => !results.some(({ _tag, id }) => _tag === "Saved" && id === earlier),
    );
    return blocked ? results : [...results, await saveEntity(save, store)];
  }, Promise.resolve([]));
