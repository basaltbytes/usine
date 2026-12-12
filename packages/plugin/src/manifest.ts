import { ToolName } from "./tool.ts";
import { EffectName, EffectMoment } from "@usine/core/effect";
import { StreamName } from "@usine/core/plugin";
import { FactoryEventKind } from "@usine/core/factory-event";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { Permission } from "@usine/core/access";
import {
  HostServiceName,
  OperationName,
  OperationScope,
  PluginName,
  streamViewFields,
} from "@usine/core/plugin";
import { type Brand, Effect, JsonSchema, Option, Result, Schema, Struct } from "effect";
import { Egress, SettingReference } from "./host.ts";
import type { MessageDeclaration } from "./message.ts";
import type { OperationDescriptor } from "./operation.ts";
import { type Plugin, SecretDeclaration } from "./plugin.ts";
import type { StreamDescriptor } from "./stream.ts";
import { WebhookDeclaration } from "./webhook.ts";

/** A JSON Schema document (draft 2020-12), with its definitions under `$defs`. */
export const JsonSchemaJson = Schema.Record(Schema.String, Schema.Json);

export type JsonSchemaJson = typeof JsonSchemaJson.Type;

/** A stream descriptor as JSON: its settings schema is a JSON Schema document. */
export const StreamDescriptorJson = Schema.Struct({
  ...streamViewFields,
  settings: JsonSchemaJson,
});

/** A catalog entry as JSON: the schema of its data is a JSON Schema document. */
export const MessageDeclarationJson = Schema.Struct({
  code: MessageCode,
  data: JsonSchemaJson,
  template: MessageTemplate,
  title: Schema.OptionFromNullOr(MessageTemplate),
});

/** An operation descriptor as JSON: the schema of its parameters is a JSON Schema document. */
export const OperationDescriptorJson = Schema.Struct({
  name: OperationName,
  label: MessageCode,
  parameters: JsonSchemaJson,
  permission: Permission,
  scope: OperationScope,
  confirm: Schema.Boolean,
});

/** A plugin's manifest as JSON: everything except its layer and its settings check. */
export const PluginManifestJson = Schema.Struct({
  name: PluginName,
  settings: JsonSchemaJson,
  secrets: Schema.Array(SecretDeclaration),
  egress: Schema.Array(Egress),
  secretSettings: SettingReference.pipe(Schema.Array, Schema.optionalKey),
  tools: Schema.Struct({
    name: ToolName,
    description: Schema.NonEmptyString,
    parameters: JsonSchemaJson,
    result: JsonSchemaJson,
    acts: Schema.Boolean,
    streams: Schema.Union([Schema.Literal("any"), Schema.Array(StreamName)]),
    bounds: Schema.OptionFromNullOr(JsonSchemaJson),
  }).pipe(Schema.Array, Schema.optionalKey),
  effects: Schema.Struct({
    name: EffectName,
    args: JsonSchemaJson,
    moments: Schema.Array(EffectMoment),
    streams: Schema.Union([Schema.Literal("any"), Schema.Array(StreamName)]),
    templated: Schema.Boolean,
    idempotent: Schema.Boolean,
    revertible: Schema.Boolean,
    instructions: Schema.OptionFromNullOr(Schema.String),
  }).pipe(Schema.Array, Schema.optionalKey),
  uses: Schema.Array(HostServiceName),
  streams: Schema.Array(StreamDescriptorJson),
  factoryEvents: Schema.Array(FactoryEventKind),
  messages: Schema.Array(MessageDeclarationJson),
  webhook: Schema.OptionFromNullOr(WebhookDeclaration),
  operations: Schema.Array(OperationDescriptorJson),
});

export type PluginManifestJson = typeof PluginManifestJson.Encoded;

/** A plugin manifest that doesn't encode, such as one that holds a function. */
export class ManifestEncodingError extends Schema.TaggedError<
  ManifestEncodingError,
  Brand.Brand<"@usine/plugin/manifest/ManifestEncodingError">
>()("ManifestEncodingError", {
  plugin: Schema.String,
  message: Schema.String,
}) {}

const jsonSchemaOf = <T>(
  plugin: string,
  path: string,
  schema: Schema.Codec<T, Schema.Json>,
): Result.Result<JsonSchema.JsonSchema, ManifestEncodingError> =>
  Result.try({
    try: () => {
      const document = Schema.toJsonSchemaDocument(schema);
      const root = { $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12, ...document.schema };
      return Object.keys(document.definitions).length === 0
        ? root
        : { ...root, $defs: document.definitions };
    },
    catch: (error) =>
      ManifestEncodingError.make({
        plugin,
        message: `The schema at ${path} has no JSON Schema: ${String(error)}`,
      }),
  });

const streamJson = (plugin: string, index: number, stream: StreamDescriptor) =>
  Result.map(jsonSchemaOf(plugin, `streams[${index}].settings`, stream.settings), (settings) => ({
    ...stream,
    settings,
  }));

const messageJson = (plugin: string, index: number, message: MessageDeclaration) =>
  Result.map(jsonSchemaOf(plugin, `messages[${index}].data`, message.data), (data) => ({
    ...message,
    data,
  }));

const operationJson = (plugin: string, index: number, operation: OperationDescriptor) =>
  Result.map(
    jsonSchemaOf(plugin, `operations[${index}].parameters`, operation.parameters),
    (parameters) => ({ ...operation, parameters }),
  );

/**
 * Encodes a plugin's manifest, everything except its `layer` and its `checkSettings`, as JSON:
 * each schema as a JSON Schema document and each environment as its JSON form. Fails when the
 * manifest holds a value that isn't data, such as a function, or a field the manifest doesn't
 * define.
 */
export const manifestJson = Effect.fn("manifestJson")(function* <Settings, Uses, Facts>(
  plugin: Plugin<Settings, Uses, Facts>,
) {
  yield* Effect.annotateCurrentSpan({ plugin: plugin.name });
  const manifest = Struct.omit(plugin, ["layer", "checkSettings"]);
  const tools = yield* Effect.forEach(plugin.tools ?? [], (spec, index) =>
    Effect.gen(function* () {
      const document = (key: string, schema: Schema.Codec<unknown, Schema.Json>) =>
        Effect.fromResult(jsonSchemaOf(plugin.name, `tools[${index}].${key}`, schema));
      return {
        ...spec,
        parameters: yield* document("parameters", spec.parameters),
        result: yield* document("result", spec.result),
        bounds: Option.isSome(spec.bounds)
          ? yield* document("bounds", spec.bounds.value).pipe(Effect.asSome)
          : Option.none(),
      };
    }),
  );
  const effects = yield* Effect.fromResult(
    Result.all(
      (plugin.effects ?? []).map((spec, index) =>
        Result.map(jsonSchemaOf(plugin.name, `effects[${index}].args`, spec.args), (args) => ({
          ...Struct.omit(spec, ["plan"]),
          args,
        })),
      ),
    ),
  );
  const settings = yield* Effect.fromResult(jsonSchemaOf(plugin.name, "settings", plugin.settings));
  const streams = yield* Effect.fromResult(
    Result.all(plugin.streams.map((stream, index) => streamJson(plugin.name, index, stream))),
  );
  const messages = yield* Effect.fromResult(
    Result.all(plugin.messages.map((message, index) => messageJson(plugin.name, index, message))),
  );
  const operations = yield* Effect.fromResult(
    Result.all(
      plugin.operations.map((operation, index) => operationJson(plugin.name, index, operation)),
    ),
  );
  const data = {
    ...(plugin.tools === undefined ? manifest : { ...manifest, tools }),
    settings,
    streams,
    messages,
    operations,
  };
  return yield* Schema.encodeUnknownEffect(PluginManifestJson)(
    plugin.effects === undefined ? data : { ...data, effects },
    { onExcessProperty: "error" },
  ).pipe(
    Effect.mapError((error) =>
      ManifestEncodingError.make({ plugin: plugin.name, message: error.message }),
    ),
  );
});
