import { Schema } from "effect";
import { objectValue } from "~/lib/configuration/json";

export type FormProblem = { readonly path: readonly (string | number)[]; readonly message: string };
export type FormFieldsProps = {
  readonly value: Schema.JsonObject;
  readonly onChange: (value: Schema.JsonObject) => void;
  readonly problems: readonly FormProblem[];
  /** Those of `problems` that refused the last save, until the value changes. */
  readonly refused?: readonly FormProblem[];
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
