import type { Effect } from "effect";
import type { AnyPlugin } from "../registry.ts";

/**
 * Presents a plugin written for the previous major of the plugin contract as a plugin of the
 * current one: its manifest and its handlers. From contract 2.0.0, a server at major N loads a
 * plugin whose peer range accepts only N−1 through the adapter of N−1, and shows a need that
 * asks for the plugin's update.
 */
export interface PluginAdapter {
  /** The major of `@usine/plugin` that the adapted plugins are written for. */
  readonly major: number;
  /**
   * Returns the current form of `exported`, a plugin package's default export. Fails with the
   * reason when `exported` isn't a plugin of `major`.
   */
  // oxlint-disable-next-line usine/no-unknown-parameters -- an import's default export, of another major's shape, which the adapter parses
  readonly adapt: (exported: unknown) => Effect.Effect<AnyPlugin, string>;
}

/**
 * The first major of `@usine/plugin` whose server adapts the plugins of the previous major: 2
 * adapts the plugins of 1. A server at 1.x serves no 0.x plugin.
 */
export const FIRST_ADAPTING_MAJOR = 2;

/**
 * The adapters that ship in the server, by major. Empty until contract 2.0.0, whose server
 * adapts the plugins of 1.x.
 */
export const pluginAdapters: ReadonlyArray<PluginAdapter> = [];
