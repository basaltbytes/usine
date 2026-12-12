import { EffectRegistry } from "@usine/config/effect";
import { StreamCatalog } from "@usine/config/stream";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import { Layer } from "effect";

/** The plugins that the server ships with, `github` and `schedule`, for the tests. */
export const shippedPlugins = [gitHubPlugin, schedulePlugin] as const;

/** The streams of the shipped plugins. */
export const shippedStreams: ReadonlyArray<StreamDescriptor> = shippedPlugins.flatMap(
  ({ streams }) => streams,
);

/** Provides the catalog of the shipped plugins' streams, which have distinct names. */
export const shippedStreamCatalog: Layer.Layer<StreamCatalog | EffectRegistry> = StreamCatalog.make(
  shippedStreams,
).pipe(
  Layer.orDie,
  Layer.merge(Layer.succeed(EffectRegistry, { specs: gitHubPlugin.effects ?? [] })),
);
