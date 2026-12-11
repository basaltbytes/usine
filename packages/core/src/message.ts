import {
  isArgumentElement,
  isDateElement,
  isLiteralElement,
  isNumberElement,
  isPluralElement,
  isPoundElement,
  isSelectElement,
  isTagElement,
  isTimeElement,
  type MessageFormatElement,
  parse,
} from "@formatjs/icu-messageformat-parser";
import { IntlMessageFormat } from "intl-messageformat";
import {
  Array as Arr,
  type Brand,
  Effect,
  type JsonSchema,
  Option,
  Predicate,
  Record as Rec,
  Result,
  Schema,
  SchemaAST,
} from "effect";

/**
 * The code of a message, such as `code_host.token_expired`: dot-separated lowercase segments,
 * whose first segment is a plugin's name or a namespace of the core's catalog, such as `run`.
 */
export const MessageCode = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_]*)+$/u, {
    message: "Expected a message code of dot-separated lowercase segments, such as run.failed",
  }),
).pipe(Schema.brand("MessageCode"));

export type MessageCode = typeof MessageCode.Type;

/**
 * A text that usine writes for a person. `message` is the default English sentence, as Markdown;
 * a client shows it as it is, or uses `code` and `data` to translate or rephrase.
 */
export class Message extends Schema.Class<Message, Brand.Brand<"@usine/core/message/Message">>(
  "@usine/core/Message",
)({
  code: MessageCode,
  /** The values that the sentence is built from. */
  data: Schema.JsonObject,
  message: Schema.String,
}) {}

/**
 * An English sentence as an ICU MessageFormat pattern, such as
 * `"{count, plural, one {# run} other {# runs}} failed in {repository}"`. A pattern takes plain
 * arguments, `plural` with the `=<n>`, `one`, and `other` selectors and `#`, and `select`; any
 * other argument type, and a tag, don't parse.
 */
export const MessageTemplate = Schema.NonEmptyString.pipe(Schema.brand("MessageTemplate"));

export type MessageTemplate = typeof MessageTemplate.Type;

/** One code of a message catalog: the schema of its data and its templates. */
export interface MessageEntry<Data = unknown> {
  readonly code: MessageCode;
  /** The values that the templates take; each argument is a top-level key of the encoded data. */
  readonly data: Schema.Codec<Data, Schema.JsonObject>;
  /** The sentence, which is Markdown once rendered. */
  readonly template: MessageTemplate;
  /** The heading, as plain text; required for a code that a failure uses. */
  readonly title: Option.Option<MessageTemplate>;
}

/**
 * Returns the first segments of the codes of `entries`, such as `run` for `run.not_found`. The
 * core's namespaces are those of its catalog, which `@usine/api/messages` computes with this
 * function; a plugin can't take one of them as its name.
 */
export const messageNamespaces = (
  entries: Iterable<{ readonly code: MessageCode }>,
): ReadonlySet<string> =>
  new Set(Arr.map(Arr.fromIterable(entries), ({ code }) => code.slice(0, code.indexOf("."))));

/** A catalog entry whose template or title doesn't parse, or names a value its data can't give. */
export class MessageEntryError extends Schema.TaggedError<
  MessageEntryError,
  Brand.Brand<"@usine/core/message/MessageEntryError">
>()("MessageEntryError", {
  code: Schema.String,
  message: Schema.String,
}) {}

/** Data that doesn't decode with its entry's schema, or that its templates can't render. */
export class MessageRenderError extends Schema.TaggedError<
  MessageRenderError,
  Brand.Brand<"@usine/core/message/MessageRenderError">
>()("MessageRenderError", {
  code: Schema.String,
  message: Schema.String,
}) {}

type ArgumentUse = "plain" | "plural" | "select";

interface PatternArgument {
  readonly name: string;
  readonly use: ArgumentUse;
}

const PLURAL_SELECTOR = /^(?:=\d+|one|other)$/u;

const argumentsOf = (
  elements: ReadonlyArray<MessageFormatElement>,
): Result.Result<ReadonlyArray<PatternArgument>, string> => {
  const found: Array<PatternArgument> = [];
  for (const element of elements) {
    if (isLiteralElement(element) || isPoundElement(element)) continue;
    if (isArgumentElement(element)) {
      found.push({ name: element.value, use: "plain" });
      continue;
    }
    if (isNumberElement(element) || isDateElement(element) || isTimeElement(element)) {
      return Result.fail(
        `\`{${element.value}, …}\` is a number, date, or time argument, which a template can't hold`,
      );
    }
    if (isTagElement(element)) return Result.fail(`\`<${element.value}>\` is a tag`);
    const nested: Array<MessageFormatElement> = [];
    if (isPluralElement(element)) {
      if (element.pluralType === "ordinal") {
        return Result.fail(`\`{${element.value}, selectordinal, …}\` is a selectordinal argument`);
      }
      if (element.offset !== 0) {
        return Result.fail(`\`{${element.value}, plural, …}\` has an offset`);
      }
      const selector = Object.keys(element.options).find((key) => !PLURAL_SELECTOR.test(key));
      if (selector !== undefined) {
        return Result.fail(
          `\`{${element.value}, plural, …}\` has the selector \`${selector}\`; only =<n>, one, and other are allowed`,
        );
      }
      found.push({ name: element.value, use: "plural" });
      nested.push(...Object.values(element.options).flatMap(({ value }) => value));
    } else if (isSelectElement(element)) {
      found.push({ name: element.value, use: "select" });
      nested.push(...Object.values(element.options).flatMap(({ value }) => value));
    }
    const inner = argumentsOf(nested);
    if (Result.isFailure(inner)) return inner;
    found.push(...inner.success);
  }
  return Result.succeed(found);
};

/** Parses `pattern` into its elements, or fails when it is outside the template syntax. */
const parsePattern = (
  pattern: MessageTemplate,
): Result.Result<
  {
    readonly elements: ReadonlyArray<MessageFormatElement>;
    readonly arguments: ReadonlyArray<PatternArgument>;
  },
  string
> =>
  Result.try({
    try: () => parse(pattern, { requiresOtherClause: true }),
    catch: (error) => `doesn't parse: ${String(error)}`,
  }).pipe(
    Result.flatMap((elements) =>
      Result.map(argumentsOf(elements), (found) => ({ elements, arguments: found })),
    ),
  );

const templatesOf = (entry: MessageEntry) => [
  { part: "template", pattern: entry.template },
  ...Option.toArray(Option.map(entry.title, (pattern) => ({ part: "title", pattern }))),
];

type ScalarKind = "string" | "integer" | "boolean";

/** The parts of a JSON Schema that tell which values it accepts. */
const JsonSchemaNode = Schema.Struct({
  $ref: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.Json),
  enum: Schema.Json.pipe(Schema.Array, Schema.optionalKey),
  const: Schema.optionalKey(Schema.Json),
  anyOf: Schema.Json.pipe(Schema.Array, Schema.optionalKey),
  oneOf: Schema.Json.pipe(Schema.Array, Schema.optionalKey),
  allOf: Schema.Json.pipe(Schema.Array, Schema.optionalKey),
});
const readNode = Schema.decodeUnknownOption(JsonSchemaNode);

/** The parts of an object's JSON Schema that list its keys. */
const ObjectJsonSchema = Schema.Struct({
  type: Schema.Literal("object"),
  properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  required: Schema.String.pipe(Schema.Array, Schema.optionalKey),
});
const readObject = Schema.decodeUnknownOption(ObjectJsonSchema);

const DEFINITION = /^#\/\$defs\//u;

const scalarOfType = (type: Schema.Json): Option.Option<ScalarKind> =>
  type === "string" || type === "integer" || type === "boolean" ? Option.some(type) : Option.none();

const scalarOfValue = (value: Schema.Json): Option.Option<ScalarKind> =>
  Predicate.isString(value)
    ? Option.some("string")
    : Predicate.isBoolean(value)
      ? Option.some("boolean")
      : Predicate.isNumber(value) && Number.isInteger(value)
        ? Option.some("integer")
        : Option.none();

/** Returns the one scalar kind that every value of `schema` has, or `None`. */
const scalarOfSchema = (
  schema: Schema.Json | JsonSchema.JsonSchema | undefined,
  definitions: JsonSchema.Definitions,
  seen: ReadonlySet<string>,
): Option.Option<ScalarKind> => {
  const read = readNode(schema);
  if (Option.isNone(read)) return Option.none();
  const node = read.value;
  if (node.$ref !== undefined) {
    const name = node.$ref.replace(DEFINITION, "");
    return seen.has(name)
      ? Option.none()
      : scalarOfSchema(definitions[name], definitions, new Set([...seen, name]));
  }
  const kinds: Array<Option.Option<ScalarKind>> = [
    ...(node.type === undefined ? [] : [scalarOfType(node.type)]),
    ...(node.enum ?? []).map(scalarOfValue),
    ...(node.const === undefined ? [] : [scalarOfValue(node.const)]),
    ...[...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])].map((member) =>
      scalarOfSchema(member, definitions, seen),
    ),
  ];
  if (kinds.length === 0 || kinds.some(Option.isNone)) return Option.none();
  const distinct = new Set(Arr.getSomes(kinds));
  const [kind] = distinct;
  return distinct.size === 1 && kind !== undefined ? Option.some(kind) : Option.none();
};

/** The scalar kind of each required top-level key of the encoded data, by key. */
const dataKeys = (
  data: Schema.Codec<unknown, Schema.JsonObject>,
): Result.Result<ReadonlyMap<string, Option.Option<ScalarKind>>, string> =>
  // An empty struct's JSON Schema accepts any value that isn't null, so it isn't an object's.
  SchemaAST.isObjects(data.ast) &&
  data.ast.propertySignatures.length === 0 &&
  data.ast.indexSignatures.length === 0
    ? Result.succeed(new Map())
    : Result.try({
        try: () => Schema.toJsonSchemaDocument(data),
        catch: (error) => `has a data schema with no JSON Schema: ${String(error)}`,
      }).pipe(
        Result.flatMap((document) => {
          const reference = document.schema.$ref;
          const root = readObject(
            Predicate.isString(reference)
              ? document.definitions[reference.replace(DEFINITION, "")]
              : document.schema,
          );
          if (Option.isNone(root)) return Result.fail("has a data schema that isn't an object");
          const required = new Set(root.value.required ?? []);
          return Result.succeed(
            new Map(
              Object.entries(root.value.properties ?? {})
                .filter(([key]) => required.has(key))
                .map(([key, schema]) => [
                  key,
                  scalarOfSchema(schema, document.definitions, new Set()),
                ]),
            ),
          );
        }),
      );

const ARGUMENT_KINDS = {
  plain: new Set<ScalarKind>(["string", "integer", "boolean"]),
  plural: new Set<ScalarKind>(["integer"]),
  select: new Set<ScalarKind>(["string", "integer", "boolean"]),
} satisfies { readonly [Use in ArgumentUse]: ReadonlySet<ScalarKind> };

/**
 * Checks a catalog entry. Fails when its template or title doesn't parse, uses an argument type
 * other than plain, `plural`, and `select`, or names a key that its data schema doesn't declare
 * as required, or declares as anything but a string, an integer, or a boolean. A `plural`
 * argument must be an integer.
 */
export const checkEntry = Effect.fn("checkEntry")(function* <Data>(entry: MessageEntry<Data>) {
  yield* Effect.annotateCurrentSpan({ code: entry.code });
  const refuse = (message: string) => MessageEntryError.make({ code: entry.code, message });
  const keys = dataKeys(entry.data);
  if (Result.isFailure(keys)) return yield* refuse(`${entry.code} ${keys.failure}`);
  for (const { part, pattern } of templatesOf(entry)) {
    const parsed = parsePattern(pattern);
    if (Result.isFailure(parsed)) {
      return yield* refuse(`The ${part} of ${entry.code} ${parsed.failure}`);
    }
    for (const { name, use } of parsed.success.arguments) {
      const declared = keys.success.get(name);
      if (declared === undefined) {
        return yield* refuse(
          `The ${part} of ${entry.code} names \`${name}\`, which its data doesn't declare as a required key`,
        );
      }
      if (Option.isNone(declared) || !ARGUMENT_KINDS[use].has(declared.value)) {
        return yield* refuse(
          use === "plural"
            ? `The ${part} of ${entry.code} counts \`${name}\`, whose data isn't an integer`
            : `The ${part} of ${entry.code} names \`${name}\`, whose data isn't a string, an integer, or a boolean`,
        );
      }
    }
  }
});

/**
 * Backslash-escapes the characters that would make a string argument Markdown markup. The colon
 * of `http://` and `https://` and the dot of `www.` are escaped too, so GFM finds a bare address
 * in the text with its escapes resolved and links it as written, not with the backslashes.
 */
const escapeMarkdown = (text: string): string =>
  text
    .replaceAll(/[\\`*_~[\]()<>!|#&]/gu, "\\$&")
    .replaceAll(/(?<=\bhttps?):(?=\/\/)|(?<=\bwww)\./giu, "\\$&");

/**
 * Returns `message` without the backslashes that escape its Markdown, for a place that shows plain
 * text, such as a terminal, a log, or a client that doesn't render Markdown yet.
 */
export const plainText = (message: string): string =>
  message.replaceAll(/\\([\\`*_~[\]()<>!|#&:.])/gu, "$1");

/** The name under which a plain argument's escaped value is passed to the formatter. */
const escapedName = (name: string) => `${name}\u0000markdown`;

/**
 * Returns `elements` with each plain argument renamed to `escapedName` of its name, so that the
 * text that a sentence shows is escaped while a `select` or `plural` still reads the raw value.
 */
const escapePlainArguments = (
  elements: ReadonlyArray<MessageFormatElement>,
): Array<MessageFormatElement> =>
  elements.map((element) => {
    if (isArgumentElement(element)) return { ...element, value: escapedName(element.value) };
    if (isSelectElement(element) || isPluralElement(element))
      return {
        ...element,
        options: Rec.map(element.options, (option) => ({
          ...option,
          value: escapePlainArguments(option.value),
        })),
      };
    return element;
  });

const format = (
  entry: MessageEntry,
  pattern: MessageTemplate,
  data: Schema.JsonObject,
  escape: boolean,
): Result.Result<string, string> =>
  parsePattern(pattern).pipe(
    Result.flatMap(({ elements, arguments: used }) => {
      const values: Record<string, string | number | boolean> = {};
      for (const { name, use } of used) {
        const value = data[name];
        if (Predicate.isString(value)) {
          if (escape && use === "plain") values[escapedName(name)] = escapeMarkdown(value);
          else values[name] = value;
        } else if (Predicate.isNumber(value) || Predicate.isBoolean(value)) {
          values[name] = value;
          if (escape) values[escapedName(name)] = value;
        } else return Result.fail(`\`${name}\` isn't a string, a number, or a boolean`);
      }
      const formatted = escape ? escapePlainArguments(elements) : [...elements];
      return Result.try({
        try: () => new IntlMessageFormat(formatted, "en").format(values),
        catch: (error) => String(error),
      });
    }),
    Result.flatMap((formatted) =>
      Predicate.isString(formatted)
        ? Result.succeed(formatted)
        : Result.fail(`The ${entry.code} template didn't format to text`),
    ),
  );

/** A sentence, and the title when its entry has one, built from an entry and its data. */
export interface RenderedMessage {
  readonly message: string;
  readonly title: Option.Option<string>;
}

/**
 * Builds the sentence, and the title when the entry has one, from an entry and its encoded data,
 * as {@link renderMessage} does, without an effect. Fails when `data` doesn't decode with the
 * entry's schema or a template doesn't render.
 */
export const renderMessageResult = (
  entry: MessageEntry,
  data: Schema.JsonObject,
): Result.Result<RenderedMessage, MessageRenderError> => {
  const refuse = (message: string) => MessageRenderError.make({ code: entry.code, message });
  const decoded = Schema.decodeResult(entry.data)(data);
  if (Result.isFailure(decoded)) {
    return Result.fail(
      refuse(`The data of ${entry.code} doesn't decode: ${decoded.failure.message}`),
    );
  }
  const message = format(entry, entry.template, data, true);
  if (Result.isFailure(message)) return Result.fail(refuse(message.failure));
  const title = Option.map(entry.title, (pattern) => format(entry, pattern, data, false));
  if (Option.isSome(title) && Result.isFailure(title.value)) {
    return Result.fail(refuse(title.value.failure));
  }
  return Result.succeed({
    message: message.success,
    title: Option.flatMap(title, Result.getSuccess),
  });
};

/**
 * Builds the sentence, and the title when the entry has one, from an entry and its encoded data,
 * in the locale `en`. String arguments of the sentence are Markdown-escaped; the title is plain
 * text. Fails when `data` doesn't decode with the entry's schema or a template doesn't render.
 */
export const renderMessage = Effect.fn("renderMessage")(function* <Data>(
  entry: MessageEntry<Data>,
  data: Schema.JsonObject,
) {
  yield* Effect.annotateCurrentSpan({ code: entry.code });
  return yield* Effect.fromResult(renderMessageResult(entry, data));
});

/**
 * Builds the sentence, and the title when the entry has one, of the entry of `code` in `catalog`
 * from its encoded data, as {@link renderMessage} does. Fails when `code` isn't in `catalog`,
 * `data` doesn't decode with its entry's schema, or a template doesn't render.
 */
export const renderFromCatalog = Effect.fn("renderFromCatalog")(function* (
  catalog: ReadonlyArray<MessageEntry>,
  code: string,
  data: Schema.JsonObject,
) {
  const entry = catalog.find((candidate) => candidate.code === code);
  if (entry === undefined) {
    return yield* MessageRenderError.make({
      code,
      message: `The code ${code} isn't in the catalog`,
    });
  }
  return yield* renderMessage(entry, data);
});

/**
 * Builds the title and the sentence of the entry of `code` in `catalog` from its encoded data.
 * Fails as {@link renderFromCatalog} does, and when the entry has no title.
 */
export const renderTitledFromCatalog = Effect.fn("renderTitledFromCatalog")(function* (
  catalog: ReadonlyArray<MessageEntry>,
  code: string,
  data: Schema.JsonObject,
) {
  const rendered = yield* renderFromCatalog(catalog, code, data);
  if (Option.isNone(rendered.title)) {
    return yield* MessageRenderError.make({
      code,
      message: `The catalog entry of ${code} has no title`,
    });
  }
  return { title: rendered.title.value, message: rendered.message };
});
