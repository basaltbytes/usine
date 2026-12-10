import { PluginName } from "@usine/core/plugin";
import { Option } from "effect";
import type { SourceHandlers } from "../../intake/intake.ts";

/** The name of the bundled schedule plugin. */
export const schedulePlugin = PluginName.make("schedule");

/** The schedule source reads no labels and adds nothing to an approval. */
export const scheduleHandlers: SourceHandlers = { labels: Option.none(), approval: Option.none() };
