import { type BrainView, brainView } from "@usine/api/brain";
import { type BrainOptions, BrainSpec } from "@usine/core/agent/brain";
import { Schema } from "effect";

const decodeBrain = Schema.decodeUnknownSync(BrainSpec);

/** Returns the view that the server sends for a brain with the fields of `brain`. */
export const viewOfBrain = ({
  harness,
  model,
  effort,
  options,
}: {
  readonly harness: string;
  readonly model: string;
  readonly effort?: string | undefined;
  /** The options other than the effort. */
  readonly options?: BrainOptions;
}): BrainView =>
  brainView(
    decodeBrain({
      harness,
      model,
      options: { ...(effort !== undefined && { effort }), ...options },
    }),
  );
