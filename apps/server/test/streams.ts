import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { bundledStreamCatalog } from "@usine/orchestrator/plugins/bundled";
import { Layer } from "effect";
import { catalogPools } from "../../../packages/orchestrator/test/support/pools.ts";

/** Provides the CEL engine and the catalog of the bundled streams, which loops on them need. */
export const celWithStreams = Layer.merge(MarcbachmannCelLayer, bundledStreamCatalog);

/** Provides what the operator API's handlers read when they start: the billing pools and the streams. */
export const apiCatalogs = Layer.merge(catalogPools, bundledStreamCatalog);
