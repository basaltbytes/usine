import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { LoadedPlugins } from "@usine/orchestrator/plugins/loaded";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import {
  shippedPlugins,
  shippedStreamCatalog,
} from "../../../packages/orchestrator/test/support/shipped-plugins.ts";
import { TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import { Layer, Option } from "effect";
import { catalogPools } from "../../../packages/orchestrator/test/support/pools.ts";

/** Provides the CEL engine and the catalog of the bundled streams, which loops on them need. */
export const celWithStreams = Layer.merge(MarcbachmannCelLayer, shippedStreamCatalog);

/** Provides what the operator API's handlers read when they start: the billing pools and the streams. */
export const apiCatalogs = Layer.merge(catalogPools, shippedStreamCatalog);

/**
 * Provides `celWithStreams` and sources that serve no stream, for a scheduler whose queued Runs
 * need no lane position.
 */
export const celWithSources = Layer.merge(celWithStreams, TriggerSources.empty);

/** Provides the bundled plugins as loaded, and the failures of the plugins' sources. */
export const loadedBundledPlugins = Layer.merge(
  LoadedPlugins.layer(
    shippedPlugins.map((plugin) => ({
      _tag: "Loaded",
      origin: {
        name: plugin.name,
        bundled: true,
        package: `@usine/plugin-${plugin.name}`,
        version: Option.none(),
      },
      plugin,
      level: "0",
      adapter: Option.none(),
    })),
  ),
  SourceFailures.layer,
);
