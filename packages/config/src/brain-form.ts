import { EFFORT_OPTION } from "@usine/core/agent/brain";
import type { ConfigurationEntityKind } from "@usine/core/configuration";
import { Array as Arr, Equal, Option, Schema } from "effect";
import type { ConfigFileError, InstancePath } from "./file.ts";
import { type Problem, problemsError } from "./problems.ts";

/** The path of the supervisor's brain in `usine.yaml`. */
const SUPERVISOR = ["settings", "supervisor"] as const;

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
  { kind: "settings", path: SUPERVISOR },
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

/** Returns the options other than the effort of the brain at `path`, or `None` if it has no map. */
const otherOptions = (
  value: Schema.Json,
  path: ReadonlyArray<string>,
): Option.Option<Schema.JsonObject> =>
  objectAt(value, path).pipe(
    Option.flatMap(optionsOf),
    Option.map(({ [EFFORT_OPTION]: _effort, ...others }) => others),
  );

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
 * Returns the JSON `value` of an entity of `kind` with `change` applied to each of its brains, with
 * the path of the brain, or `None` if `change` returns `None` for all of them.
 */
const changeBrains = (
  kind: ConfigurationEntityKind,
  value: Schema.Json,
  change: (
    brain: Schema.JsonObject,
    path: ReadonlyArray<string>,
  ) => Option.Option<Schema.JsonObject>,
): Option.Option<Schema.JsonObject> =>
  brainPaths(kind).reduce<Option.Option<Schema.JsonObject>>(
    (changed, path) =>
      Option.orElse(
        changeAt(
          Option.getOrElse(changed, () => value),
          path,
          (brain) => change(brain, path),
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
 * brain has its `effort`, if it has one, beside its model, and `options` only for the other ones.
 */
export const brainForm = <Value extends Schema.Json>(
  kind: ConfigurationEntityKind,
  value: Value,
): Value | Schema.JsonObject =>
  Option.getOrElse(
    changeBrains(kind, value, (brain) =>
      Option.flatMap(jsonObject(brain[OPTIONS]), ({ [EFFORT_OPTION]: effort, ...others }) => {
        const kept = Object.keys(others).length > 0;
        // Nothing to move: the form has the options as they are stored.
        if (effort === undefined && kept) return Option.none();
        return Option.some(
          replaceKey(brain, OPTIONS, {
            ...(effort === undefined ? {} : { [EFFORT_OPTION]: effort }),
            ...(kept ? { [OPTIONS]: others } : {}),
          }),
        );
      }),
    ),
    (): Value | Schema.JsonObject => value,
  );

/**
 * Returns form JSON of an entity of `kind` as the configuration stores it: without the `options` of
 * a brain that has none.
 */
export const storedBrains = (
  kind: ConfigurationEntityKind,
  value: Schema.JsonObject,
): Schema.JsonObject => {
  const moved = Option.getOrElse(effortToOptions(kind, value), () => value);
  return Option.getOrElse(
    changeBrains(kind, moved, (brain) =>
      Option.exists(jsonObject(brain[OPTIONS]), (options) => Object.keys(options).length === 0)
        ? Option.some(replaceKey(brain, OPTIONS, {}))
        : Option.none(),
    ),
    () => moved,
  );
};

/**
 * Returns `form`, the form JSON of an entity of `kind`, with `options` at each brain that lacks the
 * key and whose brain in `stored` has options other than the effort, which `options` gets. Returns
 * `None` if there is no such brain.
 */
const withMissingOptions = (
  kind: ConfigurationEntityKind,
  form: Schema.Json,
  stored: Schema.Json,
  options: (others: Schema.JsonObject) => Schema.JsonObject,
): Option.Option<Schema.JsonObject> =>
  changeBrains(kind, form, (brain, path) => {
    if (Object.hasOwn(brain, OPTIONS)) return Option.none();
    return otherOptions(stored, path).pipe(
      Option.filter((others) => Object.keys(others).length > 0),
      Option.map((others) => ({ ...brain, [OPTIONS]: options(others) })),
    );
  });

/**
 * Returns `form`, the form JSON that replaces the `stored` value of an entity of `kind`, with the
 * stored options of each brain that it sends without `options`, or `None` if it leaves none out. A
 * form that shows only the effort can send a brain without them. `options: {}` removes them.
 */
export const keepStoredOptions = (
  kind: ConfigurationEntityKind,
  form: Schema.JsonObject,
  stored: Schema.Json,
): Option.Option<Schema.JsonObject> => withMissingOptions(kind, form, stored, (others) => others);

/**
 * Returns `form`, the form JSON of a text that replaces the `stored` value of an entity of `kind`,
 * with `options: {}` at each brain whose stored options the text removes, so that a save of the
 * form removes them too.
 */
export const markRemovedOptions = <Form extends Schema.Json>(
  kind: ConfigurationEntityKind,
  form: Form,
  stored: Schema.Json,
): Form | Schema.JsonObject =>
  Option.getOrElse(
    withMissingOptions(kind, form, stored, () => ({})),
    (): Form | Schema.JsonObject => form,
  );

/** The problem of a text that changes options of the supervisor that its form would lose. */
export const SUPERVISOR_OPTIONS_MESSAGE =
  "The form can't keep this change to the options. Save it as text first.";

/**
 * Returns the problem that keeps `value`, which the text of an entity of `kind` has in place of
 * `stored`, out of the form, or `None`. The settings form sends a supervisor without `options`,
 * and a save then keeps the stored ones, so the form would undo a change of them in the text.
 */
export const supervisorOptionsProblem = (
  kind: ConfigurationEntityKind,
  value: Schema.Json,
  stored: Option.Option<Schema.Json>,
): Option.Option<Problem> => {
  if (kind !== "settings") return Option.none();
  const before = stored.pipe(
    Option.flatMap((settings) => otherOptions(settings, SUPERVISOR)),
    Option.getOrElse((): Schema.JsonObject => ({})),
  );
  return otherOptions(value, SUPERVISOR).pipe(
    Option.filter((options) => !Equal.equals(options, before)),
    Option.map(() => ({ path: [...SUPERVISOR, OPTIONS], message: SUPERVISOR_OPTIONS_MESSAGE })),
  );
};

/**
 * Returns the `path` of a problem in the stored value of an entity of `kind` as the path in its form
 * JSON, which has the effort of a brain beside its model.
 */
export const brainFormPath = (
  kind: ConfigurationEntityKind,
  path: ReadonlyArray<string | number>,
): ReadonlyArray<string | number> => {
  const brain = brainPaths(kind).find((candidate) =>
    Equal.equals(path, [...candidate, OPTIONS, EFFORT_OPTION]),
  );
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
