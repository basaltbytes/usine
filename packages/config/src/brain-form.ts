import { EFFORT_OPTION } from "@usine/core/agent/brain";
import type { ConfigurationEntityKind } from "@usine/core/configuration";
import { Array as Arr, Equal, Option, Schema } from "effect";
import type { ConfigFileError, InstancePath } from "./file.ts";
import { type Problem, problemsError } from "./problems.ts";

/**
 * The brains in the JSON of an entity, by its kind. An agent file has those of `agent`, and
 * `usine.yaml` those of `settings`.
 */
const BRAINS: ReadonlyArray<{
  readonly kind: ConfigurationEntityKind;
  readonly path: ReadonlyArray<string>;
}> = [
  { kind: "agent", path: [] },
  { kind: "agent", path: ["decision"] },
  { kind: "settings", path: ["settings", "supervisor"] },
];

const brainPaths = (kind: ConfigurationEntityKind) =>
  BRAINS.filter((brain) => brain.kind === kind).map(({ path }) => path);

const OPTIONS = "options";

const jsonObject = Schema.decodeUnknownOption(Schema.JsonObject);

/** Returns the object at `path` in `value`, or `None` if there is none. */
const objectAt = (
  value: Schema.Json,
  path: ReadonlyArray<string>,
): Option.Option<Schema.JsonObject> =>
  path.reduce(
    (fields, key) => Option.flatMap(fields, (parent) => jsonObject(parent[key])),
    jsonObject(value),
  );

/** Returns the options of `brain`, empty if it has no such key, or `None` if they aren't a map. */
const optionsOf = (brain: Schema.JsonObject): Option.Option<Schema.JsonObject> =>
  Object.hasOwn(brain, OPTIONS) ? jsonObject(brain[OPTIONS]) : Option.some({});

/** Returns `value` with `change` applied to the object at `path`, or `None` if it stays. */
const changeAt = (
  value: Schema.Json | undefined,
  [key, ...rest]: ReadonlyArray<string>,
  change: (brain: Schema.JsonObject) => Option.Option<Schema.JsonObject>,
): Option.Option<Schema.JsonObject> =>
  Option.flatMap(jsonObject(value), (fields) =>
    key === undefined
      ? change(fields)
      : Option.map(changeAt(fields[key], rest, change), (next) => ({ ...fields, [key]: next })),
  );

/**
 * Returns the JSON `value` of an entity of `kind` with `change` applied to each of its brains, or
 * `None` if `change` returns `None` for all of them.
 */
const changeBrains = (
  kind: ConfigurationEntityKind,
  value: Schema.Json,
  change: (brain: Schema.JsonObject) => Option.Option<Schema.JsonObject>,
): Option.Option<Schema.JsonObject> =>
  brainPaths(kind).reduce<Option.Option<Schema.JsonObject>>(
    (changed, path) =>
      Option.orElse(
        changeAt(
          Option.getOrElse(changed, () => value),
          path,
          change,
        ),
        () => changed,
      ),
    Option.none(),
  );

/** Returns `fields` with the entries of `next` in the place of `key`, and without `dropped`. */
const replaceKey = (
  fields: Schema.JsonObject,
  key: string,
  next: Schema.JsonObject,
  dropped?: string,
): Schema.JsonObject =>
  Object.fromEntries(
    Object.entries(fields).flatMap(([name, field]) =>
      name === key ? Object.entries(next) : name === dropped ? [] : [[name, field]],
    ),
  );

/**
 * Returns the JSON `value` of an entity of `kind` with the `effort` of each brain under its
 * `options`, or `None` if no brain has the key `effort`. A brain with an effort in both places, or
 * with `options` that aren't a map, stays, so that validation refuses it.
 */
export const effortToOptions = (
  kind: ConfigurationEntityKind,
  value: Schema.Json,
): Option.Option<Schema.JsonObject> =>
  changeBrains(kind, value, (brain) => {
    const effort = brain[EFFORT_OPTION];
    const options = optionsOf(brain);
    return effort === undefined ||
      Option.isNone(options) ||
      Object.hasOwn(options.value, EFFORT_OPTION)
      ? Option.none()
      : Option.some(
          replaceKey(
            brain,
            EFFORT_OPTION,
            { [OPTIONS]: { [EFFORT_OPTION]: effort, ...options.value } },
            OPTIONS,
          ),
        );
  });

/**
 * Returns the stored `value` of an entity of `kind` as form JSON, which clients read and send: each
 * brain has its `effort` beside its model, and `options` only for the other ones.
 */
export const brainForm = <Value extends Schema.Json>(
  kind: ConfigurationEntityKind,
  value: Value,
): Value | Schema.JsonObject =>
  Option.getOrElse(
    changeBrains(kind, value, (brain) =>
      Option.flatMap(jsonObject(brain[OPTIONS]), ({ [EFFORT_OPTION]: effort, ...others }) => {
        if (effort === undefined) return Option.none();
        const form = { [EFFORT_OPTION]: effort };
        const kept = Object.keys(others).length > 0;
        return Option.some(
          replaceKey(brain, OPTIONS, kept ? { ...form, [OPTIONS]: others } : form),
        );
      }),
    ),
    (): Value | Schema.JsonObject => value,
  );

/** Returns form JSON of an entity of `kind` as the configuration stores it. */
export const storedBrains = (
  kind: ConfigurationEntityKind,
  value: Schema.JsonObject,
): Schema.JsonObject => Option.getOrElse(effortToOptions(kind, value), () => value);

/**
 * Returns the `path` of a problem in the stored value of `form`, the form JSON of an entity of
 * `kind`, as the path in `form`. A brain of a form without `effort` and `options` is stored without
 * `options`, so a problem of that key is one of its `effort`.
 */
export const brainFormPath = (
  kind: ConfigurationEntityKind,
  form: Schema.Json,
  path: ReadonlyArray<string | number>,
): ReadonlyArray<string | number> => {
  const brain = brainPaths(kind).find((candidate) => {
    const options = [...candidate, OPTIONS];
    return (
      Equal.equals(path, [...options, EFFORT_OPTION]) ||
      (Equal.equals(path, options) &&
        Option.exists(objectAt(form, candidate), (fields) => !Object.hasOwn(fields, OPTIONS)))
    );
  });
  return brain === undefined ? path : [...brain, EFFORT_OPTION];
};

/** The validation message of a brain that still has the `effort` key of earlier versions. */
export const RETIRED_EFFORT_MESSAGE =
  "effort was replaced by options. Write the effort under options, such as options: { effort: high }";

/** The validation message of a brain with `effort` and with `options` that aren't a map. */
export const OPTIONS_MAP_MESSAGE =
  "Expected options to be a map of option IDs, such as options: { effort: high }";

/**
 * Returns the problem of the JSON `value` of an entity of `kind`, an agent or the settings, whose
 * brains still have the `effort` key of earlier versions, or `None`. The problem of a brain whose
 * `options` aren't a map is at `options`, because form JSON can have `effort` beside them.
 */
export const retiredEffort = (
  file: InstancePath,
  kind: ConfigurationEntityKind,
  value: Schema.Json,
): Option.Option<ConfigFileError> => {
  const problems = brainPaths(kind).flatMap((path): ReadonlyArray<Problem> =>
    Option.match(objectAt(value, path), {
      onNone: () => [],
      onSome: (brain) => {
        if (!Object.hasOwn(brain, EFFORT_OPTION)) return [];
        return Option.isNone(optionsOf(brain))
          ? [{ path: [...path, OPTIONS], message: OPTIONS_MAP_MESSAGE }]
          : [{ path: [...path, EFFORT_OPTION], message: RETIRED_EFFORT_MESSAGE }];
      },
    }),
  );
  return Arr.isArrayNonEmpty(problems) ? Option.some(problemsError(file, problems)) : Option.none();
};
