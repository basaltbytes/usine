import type { PluginJsonSchemaView } from "@usine/api/configuration";
import { Schema } from "effect";

/** A setting of a plugin, as its settings schema describes it. */
export type PluginSetting = {
  /** The setting's key in the plugin's entry. */
  readonly key: string;
  /** The schema's `title`, or the key without one. */
  readonly label: string;
  readonly description: string | undefined;
  /** The schema's `default` as text: a string as is, and any other value as JSON. */
  readonly defaultText: string | undefined;
};

/** A setting that the plugins view renders as a field: text, a number, a checkbox, or a choice. */
export type PluginSettingField = PluginSetting & {
  readonly required: boolean;
  readonly kind: "string" | "number" | "boolean" | "choice";
  /** The values of a `choice` field; empty for the other kinds. */
  readonly options: readonly string[];
};

/**
 * The settings of a plugin's schema: the ones that a field shows, and the others, such as an
 * object or a list, which the text editor changes.
 */
export type PluginSettingFields = {
  readonly fields: readonly PluginSettingField[];
  readonly other: readonly PluginSetting[];
};

const isObject = Schema.is(Schema.JsonObject);
const isString = Schema.is(Schema.String);
const isStrings = Schema.is(Schema.Array(Schema.String));

const objectAt = (value: Schema.Json | undefined): Schema.JsonObject =>
  value !== undefined && isObject(value) ? value : {};

/** Returns `node` with a `$ref` to a definition under `$defs` replaced by that definition. */
const resolved = (node: Schema.JsonObject, root: Schema.JsonObject): Schema.JsonObject => {
  const prefix = "#/$defs/";
  const raw = node["$ref"];
  const ref: string = isString(raw) ? raw : "";
  if (!ref.startsWith(prefix)) return node;
  return objectAt(objectAt(root["$defs"])[ref.slice(prefix.length)]);
};

/**
 * Returns the type of `node`: a number may be written as `anyOf` a number and the strings of the
 * non-finite numbers, and an optional setting as `anyOf` its type and `null`.
 */
const kindOf = (
  node: Schema.JsonObject,
  root: Schema.JsonObject,
): Pick<PluginSettingField, "kind" | "options"> | undefined => {
  const options = node["enum"];
  if (node["type"] === "string" && options !== undefined)
    return isStrings(options) ? { kind: "choice", options } : undefined;
  switch (node["type"]) {
    case "string":
      return { kind: "string", options: [] };
    case "number":
    case "integer":
      return { kind: "number", options: [] };
    case "boolean":
      return { kind: "boolean", options: [] };
  }
  const anyOf = node["anyOf"];
  if (!Array.isArray(anyOf)) return undefined;
  const branches = anyOf.map((branch) => resolved(objectAt(branch), root));
  const numeric = branches.find(({ type }) => type === "number" || type === "integer");
  if (numeric !== undefined) return { kind: "number", options: [] };
  const [only, ...rest] = branches.filter(({ type }) => type !== "null");
  return only !== undefined && rest.length === 0 ? kindOf(only, root) : undefined;
};

/**
 * Reads the top-level properties of a plugin's settings schema, as the server serves it, into the
 * fields of the plugins view.
 */
export const pluginSettingFields = (schema: PluginJsonSchemaView): PluginSettingFields => {
  const root = resolved(schema, schema);
  const required = root["required"];
  const fields: PluginSettingField[] = [];
  const other: PluginSetting[] = [];
  for (const [key, property] of Object.entries(objectAt(root["properties"]))) {
    const node = resolved(objectAt(property), schema);
    const title = node["title"];
    const description = node["description"];
    const fallback = node["default"];
    const setting: PluginSetting = {
      key,
      label: isString(title) ? title : key,
      description: isString(description) ? description : undefined,
      defaultText:
        fallback === undefined
          ? undefined
          : isString(fallback)
            ? fallback
            : JSON.stringify(fallback),
    };
    // A field's path is dotted, so a key with a dot is changed as text.
    const kind = key.includes(".") ? undefined : kindOf(node, schema);
    if (kind === undefined) other.push(setting);
    else
      fields.push({ ...setting, required: isStrings(required) && required.includes(key), ...kind });
  }
  return { fields, other };
};
