import { Permission } from "@usine/core/access";
import { Can } from "@usine/core/can";
import { FactoryEventKind } from "@usine/core/factory-event";
import { Message } from "@usine/core/message";
import {
  HostServiceName,
  OperationName,
  OperationScope,
  PluginName,
  StreamName,
} from "@usine/core/plugin";
import { type Brand, Schema } from "effect";

/** A JSON Schema document (draft 2020-12), with its definitions under `$defs`. */
export const PluginJsonSchemaView = Schema.Record(Schema.String, Schema.Json);
export type PluginJsonSchemaView = typeof PluginJsonSchemaView.Type;

/** A secret that a plugin reads: what its entry maps it to, and whether that variable is set. */
export const PluginSecretView = Schema.Struct({
  id: Schema.String,
  /** What the secret is, as the plugin's manifest describes it. */
  description: Schema.String,
  /** Whether the plugin can't run without it. */
  required: Schema.Boolean,
  /** The environment variable that the plugin's entry maps the secret to, or null for none. */
  variable: Schema.NullOr(Schema.String),
  /** Whether that variable is set in the server's environment. The value is never served. */
  set: Schema.Boolean,
});
export type PluginSecretView = typeof PluginSecretView.Type;

/** A stream that a plugin contributes, with the JSON Schema of a loop's settings for it. */
export const PluginStreamView = Schema.Struct({
  name: StreamName,
  label: Schema.String,
  settings: PluginJsonSchemaView,
});
export type PluginStreamView = typeof PluginStreamView.Type;

/** An optional host service that a plugin lists in `uses`, with what it gives the plugin. */
export const PluginUseView = Schema.Struct({ service: HostServiceName, sentence: Message });
export type PluginUseView = typeof PluginUseView.Type;

/** A kind of the factory's events that a plugin receives, with what it gives the plugin. */
export const PluginFactoryEventView = Schema.Struct({
  event: FactoryEventKind,
  sentence: Message,
});
export type PluginFactoryEventView = typeof PluginFactoryEventView.Type;

/** An operation that a plugin declares, which a signed-in person or an agent's token can call. */
export const PluginOperationView = Schema.Struct({
  name: OperationName,
  /** The label from the plugin's catalog, such as "Check again now". */
  label: Schema.String,
  /** The right that the caller needs on the operation's scope. */
  permission: Permission,
  scope: OperationScope,
  /** Whether a client asks the person before it calls the operation. */
  confirm: Schema.Boolean,
});
export type PluginOperationView = typeof PluginOperationView.Type;

/**
 * What a plugin's manifest declares, from its JSON form: its settings schema, its secrets, the
 * hosts that it can reach, its streams, what it reaches beyond them, and its operations.
 */
export const PluginManifestView = Schema.Struct({
  /** The JSON Schema of the settings under the plugin's entry in `plugins`. */
  settings: PluginJsonSchemaView,
  secrets: Schema.Array(PluginSecretView),
  /**
   * The host patterns that the plugin's HTTP client can reach, such as `*.sentry.io`. Where the
   * manifest names a setting, this is the host of the setting's URL.
   */
  egress: Schema.Array(Schema.String),
  streams: Schema.Array(PluginStreamView),
  /** Whether the plugin receives deliveries at `POST /webhooks/<plugin>`. */
  webhook: Schema.Boolean,
  uses: Schema.Array(PluginUseView),
  factoryEvents: Schema.Array(PluginFactoryEventView),
  operations: Schema.Array(PluginOperationView),
});
export type PluginManifestView = typeof PluginManifestView.Type;

/** A finding of a plugin's preflight, with the title and sentence from its catalog. */
export const PluginPreflightFindingView = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  message: Schema.String,
});
export type PluginPreflightFindingView = typeof PluginPreflightFindingView.Type;

/** The last preflight of a plugin in the running server. */
export class PluginPreflightView extends Schema.Class<
  PluginPreflightView,
  Brand.Brand<"@usine/api/configuration/plugins/PluginPreflightView">
>("PluginPreflightView")({
  plugin: PluginName,
  /** `Failed` keeps the plugin stopped; `Degraded` lets it run with its findings shown. */
  outcome: Schema.Literals(["Passed", "Degraded", "Failed"]),
  findings: Schema.Array(PluginPreflightFindingView),
  /** When the preflight ended, as an ISO 8601 timestamp. */
  at: Schema.String,
}) {}

/** What a member may do with a plugin now. */
export const PluginCan = Schema.Struct({
  /** Needs instance admin, and a plugin that the server loaded. */
  runPreflight: Can,
});
export type PluginCan = typeof PluginCan.Type;

/**
 * How the server loaded a plugin: `Loaded`, `Refused` before any of its code ran, or `Failed` at
 * or after its import.
 */
export const PluginLoadView = Schema.Literals(["Loaded", "Refused", "Failed"]);
export type PluginLoadView = typeof PluginLoadView.Type;

/** A plugin that ships with the server or that the instance declares, as the server loaded it. */
export class PluginView extends Schema.Class<
  PluginView,
  Brand.Brand<"@usine/api/configuration/plugins/PluginView">
>("PluginView")({
  name: PluginName,
  /** Whether the plugin ships with the server, which always loads it. */
  bundled: Schema.Boolean,
  /** The npm package that holds the plugin. */
  package: Schema.String,
  /** The package's version, or null when the server couldn't read it. */
  version: Schema.NullOr(Schema.String),
  /** The contract level that a loaded plugin was written for, such as `0.4`; null otherwise. */
  level: Schema.NullOr(Schema.String),
  /** The level of the adapter that serves a loaded plugin, or null when it needs none. */
  adapter: Schema.NullOr(Schema.String),
  load: PluginLoadView,
  /** Why the server refused the plugin or why it failed; null for a loaded plugin. */
  reason: Schema.NullOr(Schema.String),
  /** Whether the plugin's layer runs now. */
  running: Schema.Boolean,
  /** The last preflight since the server started, or null before the first one. */
  preflight: Schema.NullOr(PluginPreflightView),
  /**
   * The manifest of a plugin that the server imported, loaded or failed after its import; null
   * for a refused plugin, and for one that failed before its manifest was read.
   */
  manifest: Schema.NullOr(PluginManifestView),
  can: PluginCan,
}) {}

/** The plugins of the instance, with the sentences that the plugins view shows around them. */
export class PluginsView extends Schema.Class<
  PluginsView,
  Brand.Brand<"@usine/api/configuration/plugins/PluginsView">
>("PluginsView")({
  /** What installing a plugin means for the instance's security. */
  trust: Message,
  /** What an agent needs to run a plugin's operation. */
  agentOperations: Message,
  /** The plugins in the order that the server loaded them; empty for a member who isn't admin. */
  plugins: Schema.Array(PluginView),
}) {}
