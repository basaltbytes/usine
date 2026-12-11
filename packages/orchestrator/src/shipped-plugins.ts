import type { LoadedInstance } from "@usine/config/instance";
import { StreamCatalog } from "@usine/config/stream";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import { Effect, Layer, Stream } from "effect";
import { CurrentInstance } from "./current-instance/current-instance.ts";
import { PluginSettingsSource } from "./plugins/host/host.ts";

/**
 * The plugins that the server ships with, `github` and `schedule`, which it loads through its
 * plugin registry like any other plugin.
 */
export const shippedPlugins = [gitHubPlugin, schedulePlugin] as const;

/** The streams of the shipped plugins. */
export const shippedStreams: ReadonlyArray<StreamDescriptor> = shippedPlugins.flatMap(
  ({ streams }) => streams,
);

/** Provides the catalog of the shipped plugins' streams, which have distinct names. */
export const shippedStreamCatalog: Layer.Layer<StreamCatalog> = StreamCatalog.make(
  shippedStreams,
).pipe(Layer.orDie);

/**
 * Gives the shipped plugins their settings from the instance's configuration until #1639 stores
 * plugin settings: `github` takes `settings.poll_interval` and `webhooks.mode`, and every other
 * plugin the empty object.
 */
export const configuredPluginSettings: Layer.Layer<PluginSettingsSource, never, CurrentInstance> =
  Layer.effect(
    PluginSettingsSource,
    Effect.map(CurrentInstance, (instances) => {
      const settingsOf = (plugin: string) => (instance: LoadedInstance) =>
        plugin === gitHubPlugin.name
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
