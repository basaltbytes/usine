import { configurationCodeHost } from "../../src/credentials.ts";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Layer } from "effect";
import { shippedStreamCatalog } from "./shipped-plugins.ts";

/** Provides the CEL engine and the catalog of the bundled streams, which loops on them need. */
export const celWithStreams = Layer.mergeAll(
  MarcbachmannCelLayer,
  shippedStreamCatalog,
  configurationCodeHost,
);

export { issueStream, pullRequestStream } from "@usine/plugin-github";
export { scheduleStream } from "@usine/plugin-schedule";
