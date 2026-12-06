import type { ConfigurationEntityKey } from "@usine/config/configuration";
import {
  ConfigurationFormKind,
  parseConfigurationForm,
  validateConfigurationForm,
} from "@usine/config/folder-codec";
import { writeYaml } from "@usine/config/yaml/writer";
import { Effect, Schema } from "effect";
import { objectValue } from "~/lib/configuration/json";

export type FormProblem = { readonly path: readonly (string | number)[]; readonly message: string };
export type FormFieldsProps = {
  readonly value: Schema.JsonObject;
  readonly onChange: (value: Schema.JsonObject) => void;
  readonly problems: readonly FormProblem[];
};

export const arrayValue = (value: Schema.Json | undefined): readonly Schema.Json[] =>
  Schema.is(Schema.Array(Schema.Json))(value) ? value : [];
export const stringValue = (value: Schema.Json | undefined): string =>
  Schema.is(Schema.String)(value) ? value : Schema.is(Schema.Finite)(value) ? String(value) : "";

export const fieldValue = (value: Schema.JsonObject, path: string): Schema.Json | undefined =>
  path
    .split(".")
    .reduce<Schema.Json | undefined>((current, key) => objectValue(current)[key], value);

export const withField = (
  value: Schema.JsonObject,
  path: string,
  next: Schema.Json | undefined,
): Schema.JsonObject => {
  const [key, ...rest] = path.split(".");
  if (key === undefined) return value;
  const copy = { ...value };
  if (rest.length > 0) copy[key] = withField(objectValue(value[key]), rest.join("."), next);
  else if (next === undefined) delete copy[key];
  else copy[key] = next;
  return copy;
};

export const readForm = (key: ConfigurationEntityKey, text: string) =>
  parseConfigurationForm(key, text).pipe(Effect.result, Effect.runSync);
export const validateForm = (key: ConfigurationEntityKey, value: Schema.JsonObject) =>
  validateConfigurationForm(key, value).pipe(Effect.result, Effect.runSync);

const encodeCiDraft = Schema.encodeSync(
  Schema.Struct({
    fixLoop: Schema.optionalKey(Schema.Json),
    timeoutSeconds: Schema.optionalKey(Schema.Json),
  }).pipe(
    Schema.encodeKeys({
      fixLoop: "fix_loop",
      timeoutSeconds: "timeout_seconds",
    }),
  ),
);

const encodeGreenDraft = Schema.encodeSync(
  Schema.Struct({
    add: Schema.optionalKey(Schema.Json),
    remove: Schema.optionalKey(Schema.Json),
    pullRequest: Schema.optionalKey(Schema.Json),
  }).pipe(Schema.encodeKeys({ pullRequest: "pull_request" })),
);

const encodeLabelsDraft = Schema.encodeSync(
  Schema.Struct({
    onStart: Schema.optionalKey(Schema.Json),
    onQuestion: Schema.optionalKey(Schema.Json),
    onBlocked: Schema.optionalKey(Schema.Json),
    onGreen: Schema.optionalKey(Schema.Json),
    outcomes: Schema.optionalKey(Schema.Json),
  }).pipe(
    Schema.encodeKeys({
      onStart: "on_start",
      onQuestion: "on_question",
      onBlocked: "on_blocked",
      onGreen: "on_green",
    }),
  ),
);

/** Returns the stored `labels` of a loop with snake_case keys, `on_green.pull_request` included. */
const labelsDraft = (labels: Schema.JsonObject): Schema.JsonObject => {
  const encoded = encodeLabelsDraft(labels);
  return labels.onGreen === undefined
    ? encoded
    : { ...encoded, on_green: encodeGreenDraft(objectValue(labels.onGreen)) };
};

export const formText = (key: ConfigurationEntityKey, value: Schema.JsonObject): string => {
  if (key.kind === "loop") {
    const {
      name: _name,
      body,
      maxCycles,
      outcomeLabels,
      selector,
      priority,
      ci,
      check,
      labels,
      ...rest
    } = value;
    const selected = objectValue(selector);
    const ranked = objectValue(priority);
    const configured = objectValue(ci);
    const named = objectValue(check);
    const declared = objectValue(labels);
    let frontmatter: Schema.JsonObject = { ...rest, max_cycles: maxCycles ?? 3 };
    // Earlier versions stored an empty list for every loop. Validation rejects a non-empty one.
    const unset =
      outcomeLabels === undefined || (Array.isArray(outcomeLabels) && outcomeLabels.length === 0);
    if (!unset) frontmatter = { ...frontmatter, outcome_labels: outcomeLabels };
    if (selected._tag === "Some")
      frontmatter = { ...frontmatter, selector: objectValue(selected.value) };
    if (ranked._tag === "Some") frontmatter = { ...frontmatter, priority: ranked.value ?? 1 };
    if (configured._tag === "Some")
      frontmatter = { ...frontmatter, ci: encodeCiDraft(objectValue(configured.value)) };
    if (named._tag === "Some") frontmatter = { ...frontmatter, check: named.value ?? "" };
    if (declared._tag === "Some")
      frontmatter = { ...frontmatter, labels: labelsDraft(objectValue(declared.value)) };
    return `---\n${writeYaml(frontmatter)}---\n${stringValue(body)}`;
  }
  if (key.kind !== "agent") return writeYaml(value);
  const { name: _name, persona, ...frontmatter } = value;
  return `---\n${writeYaml(frontmatter)}---\n${stringValue(persona)}`;
};

export const hasForm = (key: ConfigurationEntityKey) => Schema.is(ConfigurationFormKind)(key.kind);
