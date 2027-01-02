import { configurationCodeHost } from "@usine/orchestrator/credentials";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import {
  shippedPlugins,
  shippedStreamCatalog,
} from "../../../packages/orchestrator/test/support/shipped-plugins.ts";
import { TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import { Effect, Layer } from "effect";
import { catalogPools } from "../../../packages/orchestrator/test/support/pools.ts";
import { loadedBundled } from "../../../packages/orchestrator/test/support/registry.ts";

/** Provides the CEL engine and the catalog of the bundled streams, which loops on them need. */
export const celWithStreams = Layer.mergeAll(
  MarcbachmannCelLayer,
  shippedStreamCatalog,
  configurationCodeHost,
);

/** Provides what the operator API's handlers read when they start: the billing pools and the streams. */
export const apiCatalogs = Layer.merge(catalogPools, shippedStreamCatalog);

/**
 * Provides `celWithStreams` and sources that serve no stream, for a scheduler whose queued Runs
 * need no lane position.
 */
export const celWithSources = Layer.mergeAll(
  celWithStreams,
  TriggerSources.empty,
  // The scheduler reads the item of an Attempt that starts, to decide whether its checkout is trusted.
  Layer.mock(ItemProjectionReader)({ get: () => Effect.succeedNone }),
);

/** Provides the bundled plugins as loaded, and the failures of the plugins' sources. */
export const loadedBundledPlugins = Layer.merge(
  loadedBundled(shippedPlugins),
  SourceFailures.layer,
);
