import { type BrainView, brainView } from "@usine/api/brain";
import { BrainRecord } from "@usine/core/agent/brain";
import { Schema } from "effect";

const decodeBrain = Schema.decodeUnknownSync(BrainRecord);

/** Returns the view that the server sends for a brain with the harness, model, and effort of `brain`. */
export const viewOfBrain = (brain: {
  readonly harness: string;
  readonly model: string;
  readonly effort?: string | undefined;
}): BrainView => brainView(decodeBrain(brain));
