import type { StreamName } from "@usine/core/plugin";
import { githubStreams } from "./streams.ts";

/** The streams that the GitHub source serves. */
export const gitHubSourceStreams: ReadonlyArray<StreamName> = githubStreams.map(({ name }) => name);
