import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { shippedStreamCatalog } from "@usine/orchestrator/shipped-plugins";
import { TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import { Layer } from "effect";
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
