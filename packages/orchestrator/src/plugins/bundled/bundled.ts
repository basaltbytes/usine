import { StreamCatalog } from "@usine/config/stream";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { scheduleStreams } from "@usine/plugin-schedule";
import { Layer } from "effect";
import { githubStreams } from "./github/streams.ts";

/** The streams of the plugins that the server bundles: `github` and `schedule`. */
export const bundledStreams: ReadonlyArray<StreamDescriptor> = [
  ...githubStreams,
  ...scheduleStreams,
];

/** Provides the catalog of the bundled streams, which have distinct names. */
export const bundledStreamCatalog: Layer.Layer<StreamCatalog> = StreamCatalog.make(
  bundledStreams,
).pipe(Layer.orDie);

export { gitHubDelivered } from "./github/delivered.ts";
