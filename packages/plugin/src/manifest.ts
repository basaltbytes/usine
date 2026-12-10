import { Environment } from "@usine/core/expression";
import { FactoryEventKind } from "@usine/core/factory-event";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { HostServiceName, PluginName, StreamName } from "@usine/core/plugin";
import { type Brand, Effect, JsonSchema, Result, Schema, Struct } from "effect";
import { HostPattern } from "./host.ts";
import type { MessageDeclaration } from "./message.ts";
import { type Plugin, SecretDeclaration } from "./plugin.ts";
import {
  LoopKey,
  SettingField,
  type StreamDescriptor,
  StreamCondition,
  StreamSubject,
} from "./stream.ts";

/** A JSON Schema document (draft 2020-12), with its definitions under `$defs`. */
export const JsonSchemaJson = Schema.Record(Schema.String, Schema.Json);

export type JsonSchemaJson = typeof JsonSchemaJson.Type;

/** A stream descriptor as JSON: its settings schema is a JSON Schema document. */
export const StreamDescriptorJson = Schema.Struct({
  name: StreamName,
  label: Schema.String,
  settings: JsonSchemaJson,
  settingFields: Schema.Array(SettingField),
  environment: Environment,
  condition: StreamCondition,
  subject: StreamSubject,
  labels: Schema.Boolean,
  pullRequest: Schema.Boolean,
  backfill: Schema.Boolean,
  loopKeys: Schema.Array(LoopKey),
});

/** A catalog entry as JSON: the schema of its data is a JSON Schema document. */
export const MessageDeclarationJson = Schema.Struct({
  code: MessageCode,
  data: JsonSchemaJson,
  template: MessageTemplate,
  title: Schema.OptionFromNullOr(MessageTemplate),
});

/** A plugin's manifest as JSON: everything except its layer. */
export const PluginManifestJson = Schema.Struct({
  name: PluginName,
  settings: JsonSchemaJson,
  secrets: Schema.Array(SecretDeclaration),
  egress: Schema.Array(HostPattern),
  uses: Schema.Array(HostServiceName),
  streams: Schema.Array(StreamDescriptorJson),
  factoryEvents: Schema.Array(FactoryEventKind),
  messages: Schema.Array(MessageDeclarationJson),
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
  schema: Schema.Codec<T, Schema.JsonObject>,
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

/**
 * Encodes a plugin's manifest, everything except its `layer`, as JSON: each schema as a JSON
 * Schema document and each environment as its JSON form. Fails when the manifest holds a value
 * that isn't data, such as a function, or a field the manifest doesn't define.
 */
export const manifestJson = Effect.fn("manifestJson")(function* <Settings, Uses>(
  plugin: Plugin<Settings, Uses>,
) {
  yield* Effect.annotateCurrentSpan({ plugin: plugin.name });
  const manifest = Struct.omit(plugin, ["layer"]);
  const settings = yield* Effect.fromResult(jsonSchemaOf(plugin.name, "settings", plugin.settings));
  const streams = yield* Effect.fromResult(
    Result.all(plugin.streams.map((stream, index) => streamJson(plugin.name, index, stream))),
  );
  const messages = yield* Effect.fromResult(
    Result.all(plugin.messages.map((message, index) => messageJson(plugin.name, index, message))),
  );
  return yield* Schema.encodeUnknownEffect(PluginManifestJson)(
    { ...manifest, settings, streams, messages },
    { onExcessProperty: "error" },
  ).pipe(
    Effect.mapError((error) =>
      ManifestEncodingError.make({ plugin: plugin.name, message: error.message }),
    ),
  );
});
