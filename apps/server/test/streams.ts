import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { bundledStreamCatalog } from "@usine/orchestrator/plugins/bundled";
import { Layer } from "effect";

/** Provides the CEL engine and the catalog of the bundled streams, which loops on them need. */
export const celWithStreams = Layer.merge(MarcbachmannCelLayer, bundledStreamCatalog);
