import type { ToolSpec } from "./tool.ts";
import type { EffectDefinition } from "./effect.ts";
import type { FactoryEventKind } from "@usine/core/factory-event";
import type { HostServiceName, PluginName } from "@usine/core/plugin";
import { type Layer, type Option, Schema } from "effect";
import type { PluginError } from "./error.ts";
import { type Host, type Egress, type SettingReference, SecretId } from "./host.ts";
import type { MessageDeclaration } from "./message.ts";
import type { OperationDescriptor, Operations } from "./operation.ts";
import type { SettingsCheck } from "./settings-check.ts";
import type { Sources } from "./source.ts";
import type { StreamDescriptor } from "./stream.ts";
import type { WebhookDeclaration } from "./webhook.ts";

/** A secret that a plugin's layer reads from `PluginSecrets`. */
export const SecretDeclaration = Schema.Struct({
  id: SecretId,
  /** What the secret is, as the administrator who sets it reads it. */
  description: Schema.NonEmptyString,
  /** Whether the plugin can't run without it. */
  required: Schema.Boolean,
});

export type SecretDeclaration = typeof SecretDeclaration.Type;

/**
 * The required handler services. The layer can also provide ToolHandlers, EffectHandlers,
 * FactoryEventListener, and Preflight. These references have defaults for plugins without those extensions.
 */
export type PluginHandlers = Sources | Operations;

/**
 * A plugin: its manifest, which is data that the server reads without running plugin code, and
 * its behaviour, including the plan for each effect.
 */
export interface Plugin<Settings = unknown, Uses = never, Facts = never> {
  /** Prefixes every name the plugin contributes. */
  readonly name: PluginName;
  readonly settings: Schema.Codec<Settings, Schema.JsonObject>;
  readonly secrets: ReadonlyArray<SecretDeclaration>;
  /** The hosts that `PluginHttp` lets the plugin reach. */
  readonly egress: ReadonlyArray<Egress>;
  /** Tools a loop can give its agent. Omitted for plugins without tools. */
  readonly tools?: ReadonlyArray<ToolSpec>;
  readonly effects?: ReadonlyArray<EffectDefinition>;
  readonly secretSettings?: ReadonlyArray<typeof SettingReference.Type>;
  /** The optional host services that its layer needs, such as `github`. */
  readonly uses: ReadonlyArray<HostServiceName>;
  readonly streams: ReadonlyArray<StreamDescriptor>;
  /** The factory's events that it receives; empty for plugins without a listener. */
  readonly factoryEvents: ReadonlyArray<FactoryEventKind>;
  /** One entry for each code that the plugin emits. */
  readonly messages: ReadonlyArray<MessageDeclaration>;
  /** The webhook entry point; the server answers 404 when the source has no `delivered`. */
  readonly webhook: Option.Option<WebhookDeclaration>;
  /** What a signed-in person can ask the plugin to do; its layer provides one handler for each. */
  readonly operations: ReadonlyArray<OperationDescriptor>;
  readonly layer: Layer.Layer<PluginHandlers, PluginError, Host<Settings> | Uses>;
  /**
   * Checks the settings against the instance before they are saved and before the layer is
   * built. It doesn't use the layer, and reads the facts of the host services listed in `uses`.
   */
  readonly checkSettings: Option.Option<SettingsCheck<Settings, Facts>>;
}

/**
 * Returns `plugin`, typed as a plugin, so that its fields are checked where it is declared.
 * `Uses` and `Facts` aren't inferred: a plugin that lists optional host services in `uses` names
 * their tags as the second type argument, and the tags of their facts as the third, and a layer
 * or a settings check that needs another service doesn't type-check.
 */
export const definePlugin = <
  Settings,
  Uses = never,
  Facts = never,
  Check extends SettingsCheck<Settings, Facts> = SettingsCheck<Settings, Facts>,
>(
  plugin: Omit<
    Plugin<Settings, NoInfer<Uses>, NoInfer<Facts>>,
    "checkSettings" | "factoryEvents"
  > & {
    readonly factoryEvents?: ReadonlyArray<FactoryEventKind>;
    readonly checkSettings: Option.Option<Check>;
  },
): Plugin<Settings, Uses, Facts> => ({ factoryEvents: [], ...plugin });

export { PluginError } from "./error.ts";
export { HostServiceName, PluginName, SourceFailure, StreamName } from "@usine/core/plugin";
