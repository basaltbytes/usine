import type { StreamName } from "@usine/core/plugin";
import { Option } from "effect";
import { ConfigFileError, type InstancePath } from "../file.ts";
import type { KnownPlugins } from "../plugin/plugin.ts";
import { pluginOfStream, type StreamCatalog } from "./catalog.ts";

/**
 * Returns the error of a stored loop or rule on `stream` if the stream's plugin isn't loaded, or
 * `None`. The plugin is one that ships with the server or one of `declared`.
 */
export const unloadedStreamError = (
  file: InstancePath,
  stream: StreamName,
  declared: ReadonlySet<string>,
  streams: StreamCatalog["Service"],
  plugins: KnownPlugins,
): Option.Option<ConfigFileError> => {
  const plugin = pluginOfStream(stream) ?? stream;
  const named = declared.has(plugin) || plugins.bundled.some((bundled) => bundled === plugin);
  if (
    !named ||
    Option.isSome(streams.get(stream)) ||
    plugins.loaded.some((name) => name === plugin) ||
    // The server's own streams belong to no plugin.
    streams.streams.some(({ name }) => pluginOfStream(name) === plugin)
  )
    return Option.none();
  const message = `The plugin of ${stream} isn't loaded.`;
  return Option.some(
    ConfigFileError.make({
      file,
      stage: "plugin",
      expression: Option.none(),
      message,
      details: [{ path: ["trigger", "on"], message }],
    }),
  );
};
