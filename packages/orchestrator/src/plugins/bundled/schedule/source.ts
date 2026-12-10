import { PluginName, type StreamName } from "@usine/core/plugin";
import { Option } from "effect";
import type { SourceHandlers } from "../../intake/intake.ts";
import { scheduleStreams } from "./streams.ts";

/** The name of the bundled schedule plugin. */
export const schedulePluginName = PluginName.make("schedule");

/** The streams that the schedule source serves. */
export const scheduleSourceStreams: ReadonlyArray<StreamName> = scheduleStreams.map(
  ({ name }) => name,
);

/** The schedule source reads no labels and adds nothing to an approval. */
export const scheduleHandlers: SourceHandlers = { labels: Option.none(), approval: Option.none() };
