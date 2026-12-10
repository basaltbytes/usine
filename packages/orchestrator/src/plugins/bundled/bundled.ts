import { StreamCatalog } from "@usine/config/stream";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Layer } from "effect";
import { githubStreams } from "./github/streams.ts";
import { scheduleStreams } from "./schedule/streams.ts";

/** The streams of the plugins that the orchestrator bundles: `github` and `schedule`. */
export const bundledStreams: ReadonlyArray<StreamDescriptor> = [
  ...githubStreams,
  ...scheduleStreams,
];

/** Provides the catalog of the bundled streams, which have distinct names. */
export const bundledStreamCatalog: Layer.Layer<StreamCatalog> = StreamCatalog.make(
  bundledStreams,
).pipe(Layer.orDie);
