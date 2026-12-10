import { Effect, Layer } from "effect";
import { CurrentInstance } from "../../current-instance/current-instance.ts";
import { PluginSettingsSource } from "../host/host.ts";
import { gitHubPluginName } from "./github/source.ts";

/**
 * Gives the bundled plugins their settings from the instance's configuration until #1639 stores
 * plugin settings: `github` takes `settings.poll_interval` and `webhooks.mode`, and every other
 * plugin the empty object.
 */
export const bundledSettingsLayer: Layer.Layer<PluginSettingsSource, never, CurrentInstance> =
  Layer.effect(
    PluginSettingsSource,
    Effect.map(CurrentInstance, (instances) => ({
      settings: (plugin) =>
        plugin === gitHubPluginName
          ? Effect.map(instances.get, ({ config }) => ({
              poll_interval: config.settings.pollInterval,
              webhooks: config.webhooks.mode,
            }))
          : Effect.succeed({}),
    })),
  );
