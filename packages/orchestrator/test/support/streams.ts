import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Layer } from "effect";
import { shippedStreamCatalog } from "../../src/shipped-plugins.ts";

/** Provides the CEL engine and the catalog of the bundled streams, which loops on them need. */
export const celWithStreams = Layer.merge(MarcbachmannCelLayer, shippedStreamCatalog);

export { issueStream, pullRequestStream } from "@usine/plugin-github";
export { scheduleStream } from "@usine/plugin-schedule";
