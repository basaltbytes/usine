import { isFactoryStream } from "@usine/core/factory-event";
import { PluginName, StreamName } from "@usine/core/plugin";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { type Brand, Context, Effect, Layer, Option, Schema } from "effect";

/** The plugin that names `stream`: its first segment, such as `github` for `github.issue`. */
export const pluginOfStream = (stream: string) => stream.split(".", 1)[0];

/** Two stream descriptors that share a name. */
export class DuplicateStreamError extends Schema.TaggedError<
  DuplicateStreamError,
  Brand.Brand<"@usine/config/stream/DuplicateStreamError">
>("@usine/config/DuplicateStreamError")("DuplicateStreamError", {
  stream: StreamName,
  message: Schema.String,
}) {}

interface RegisteredStream extends StreamDescriptor {
  readonly owner: PluginName;
  readonly ownsKey: boolean;
  readonly projectsItem: boolean;
}

/** The stream descriptors that loops can listen to, by name. */
export class StreamCatalog extends Context.Service<
  StreamCatalog,
  {
    /** Every registered descriptor, in registration order. */
    readonly streams: ReadonlyArray<StreamDescriptor>;
    readonly get: (name: StreamName) => Option.Option<RegisteredStream>;
  }
>()("@usine/config/stream/catalog/StreamCatalog") {
  /** Provides a catalog of `streams`; fails when two descriptors share a name. */
  static readonly make = (
    streams: ReadonlyArray<StreamDescriptor>,
  ): Layer.Layer<StreamCatalog, DuplicateStreamError> =>
    Layer.effect(StreamCatalog, makeStreamCatalog(streams));
}

/** Builds the catalog of `streams` without a layer; fails when two descriptors share a name. */
export const makeStreamCatalog = Effect.fn("StreamCatalog.make")(function* (
  streams: ReadonlyArray<StreamDescriptor>,
) {
  const byName = new Map<string, RegisteredStream>();
  for (const descriptor of streams) {
    if (byName.has(descriptor.name))
      return yield* DuplicateStreamError.make({
        stream: descriptor.name,
        message: `Expected one stream named ${descriptor.name}; two descriptors declare it`,
      });
    const ownsKey = !isFactoryStream(descriptor.name);
    byName.set(descriptor.name, {
      ...descriptor,
      owner: PluginName.make(descriptor.name.split(".")[0] ?? descriptor.name),
      ownsKey,
      projectsItem: ownsKey && descriptor.subject === "item",
    });
  }
  yield* Effect.logDebug("Registered streams", { streams: [...byName.keys()] });
  return StreamCatalog.of({
    streams,
    get: (name) => Option.fromUndefinedOr(byName.get(name)),
  });
});
