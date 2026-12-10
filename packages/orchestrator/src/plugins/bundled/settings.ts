import type { LoadedInstance } from "@usine/config/instance";
import { Effect, Layer, Stream } from "effect";
import { CurrentInstance } from "../../current-instance/current-instance.ts";
import { PluginSettingsSource } from "../host/host.ts";
import { gitHubPluginName } from "@usine/github/items";

/**
 * Gives the bundled plugins their settings from the instance's configuration until #1639 stores
 * plugin settings: `github` takes `settings.poll_interval` and `webhooks.mode`, and every other
 * plugin the empty object.
 */
export const bundledSettingsLayer: Layer.Layer<PluginSettingsSource, never, CurrentInstance> =
  Layer.effect(
    PluginSettingsSource,
    Effect.map(CurrentInstance, (instances) => {
      const settingsOf = (plugin: string) => (instance: LoadedInstance) =>
        plugin === gitHubPluginName
          ? {
              poll_interval: instance.config.settings.pollInterval,
              webhooks: instance.config.webhooks.mode,
            }
          : {};
      return {
        settings: (plugin) => Effect.map(instances.get, settingsOf(plugin)),
        changes: (plugin) => Stream.map(instances.changes, settingsOf(plugin)),
      };
    }),
  );
