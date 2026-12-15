import { createHash } from "node:crypto";

const annotations = new Set(["title", "description", "examples", "example", "$comment", "summary"]);
const schemaMaps = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "schemas",
  "$defs",
]);
const literals = new Set(["enum", "const", "default", "required"]);

const mapObject = (object, map) =>
  Object.fromEntries(
    Object.keys(object)
      .sort()
      .map((key) => [key, map(object[key])]),
  );

/** Keep field names and literal values, even when they happen to be annotation keywords. */
const canonicalLiteral = (value) => {
  if (Array.isArray(value)) return value.map(canonicalLiteral);
  if (!(value instanceof Object)) return value;
  return mapObject(value, canonicalLiteral);
};

/**
 * Removes documentation and sorts keys. For a catalog entry, resolve its local definitions so
 * naming a schema or inlining it gives the same contract. OpenAPI keeps its component references.
 */
export const normalizeSchema = (schema, definitions, seen = new Set()) => {
  const inner = (value) => normalizeSchema(value, definitions, seen);
  if (Array.isArray(schema)) return schema.map(inner);
  if (!(schema instanceof Object)) return schema;
  if (definitions !== undefined) {
    const name = /^#\/\$defs\/(.+)$/u.exec(schema.$ref)?.[1];
    if (name !== undefined && !seen.has(name) && Object.hasOwn(definitions, name)) {
      const target = normalizeSchema(definitions[name], definitions, new Set([...seen, name]));
      // A $ref can also carry constraints on the referenced schema.
      const { $ref: _ref, ...siblings } = schema;
      const constraints = inner(siblings);
      return Object.keys(constraints).length === 0 ? target : { allOf: [target, constraints] };
    }
  }
  return Object.fromEntries(
    Object.keys(schema)
      .sort()
      .filter((key) => !annotations.has(key) && !(definitions !== undefined && key === "$defs"))
      .map((key) => {
        const value = schema[key];
        if (literals.has(key)) return [key, canonicalLiteral(value)];
        if (schemaMaps.has(key)) return [key, mapObject(value, inner)];
        return [key, inner(value)];
      }),
  );
};

/** The first 64 bits of the SHA-256 digest of the 0.x wire contract and English catalog. */
export const contractFingerprint = ({ document, catalog }) => {
  const { info: _info, ...api } = document;
  const messages = mapObject(catalog.messages, ({ message, title, data }) => ({
    message,
    title,
    data: normalizeSchema(data, data.$defs ?? {}),
  }));
  const contract = JSON.stringify([normalizeSchema(api), catalog.locale, messages]);
  return createHash("sha256").update(contract).digest("hex").slice(0, 16);
};
