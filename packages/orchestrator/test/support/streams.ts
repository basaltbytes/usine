import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Layer } from "effect";
import { bundledStreamCatalog } from "../../src/plugins/bundled/bundled.ts";

/** Provides the CEL engine and the catalog of the bundled streams, which loops on them need. */
export const celWithStreams = Layer.merge(MarcbachmannCelLayer, bundledStreamCatalog);

export { issueStream, pullRequestStream } from "../../src/plugins/bundled/github/streams.ts";
export { scheduleStream } from "../../src/plugins/bundled/schedule/streams.ts";
