import type { FactoryEventKind } from "@usine/core/factory-event";
import type { HostServiceName, PluginName } from "@usine/core/plugin";
import { type Layer, Schema } from "effect";
import type { PluginError } from "./error.ts";
import { type Host, type HostPattern, SecretId } from "./host.ts";
import type { MessageDeclaration } from "./message.ts";
import type { Sources } from "./source.ts";
import type { StreamDescriptor } from "./stream.ts";

/** A secret that a plugin's layer reads from `PluginSecrets`. */
export const SecretDeclaration = Schema.Struct({
  id: SecretId,
  /** What the secret is, as the administrator who sets it reads it. */
  description: Schema.NonEmptyString,
  /** Whether the plugin can't run without it. */
  required: Schema.Boolean,
});

export type SecretDeclaration = typeof SecretDeclaration.Type;

/** The handler services that a plugin's layer provides. */
export type PluginHandlers = Sources;

/**
 * A plugin: its manifest, which is data that the server reads without running plugin code, and
 * its `layer`, which provides its handlers. Every field except `layer` is the manifest.
 */
export interface Plugin<Settings = unknown, Uses = never> {
  /** Prefixes every name the plugin contributes. */
  readonly name: PluginName;
  readonly settings: Schema.Codec<Settings, Schema.JsonObject>;
  readonly secrets: ReadonlyArray<SecretDeclaration>;
  /** The hosts that `PluginHttp` lets the plugin reach. */
  readonly egress: ReadonlyArray<HostPattern>;
  /** The optional host services that its layer needs, such as `github`. */
  readonly uses: ReadonlyArray<HostServiceName>;
  readonly streams: ReadonlyArray<StreamDescriptor>;
  /** The factory's events that it receives; empty until #1638 declares their kinds. */
  readonly factoryEvents: ReadonlyArray<FactoryEventKind>;
  /** One entry for each code that the plugin emits. */
  readonly messages: ReadonlyArray<MessageDeclaration>;
  readonly layer: Layer.Layer<PluginHandlers, PluginError, Host<Settings> | Uses>;
}

/**
 * Returns `plugin`, typed as a plugin, so that its fields are checked where it is declared.
 * `Uses` isn't inferred from the layer: a plugin that lists optional host services in `uses`
 * names their tags as the second type argument, and a layer that needs another service doesn't
 * type-check.
 */
export const definePlugin = <Settings, Uses = never>(
  plugin: Plugin<Settings, NoInfer<Uses>>,
): Plugin<Settings, Uses> => plugin;

export { PluginError } from "./error.ts";
export { HostServiceName, PluginName, SourceFailure, StreamName } from "@usine/core/plugin";
