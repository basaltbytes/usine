import { LoopLabelRecords } from "@usine/engine/loop-labels";
import { Effect, Layer } from "effect";

/** Records no loop label change, for operator tests whose Loops declare none. */
export const noLoopLabelRecords = Layer.succeed(LoopLabelRecords)({
  record: () => Effect.void,
  onItem: () => Effect.succeed([]),
  failed: () => Effect.succeed([]),
});
