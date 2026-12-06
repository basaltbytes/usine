import { StepOutputStore } from "@usine/engine/step-outputs";
import { memoryStepOutputLayer } from "@usine/engine/step-outputs/memory";
import { Effect, Layer } from "effect";

/** Stores no step output, for operator tests whose Runs return none. */
export const noStepOutputs = Layer.succeed(StepOutputStore)({
  write: () => Effect.die("an operator read writes no step output"),
  list: () => Effect.succeed([]),
  read: () => Effect.succeedNone,
  readCompressed: () => Effect.succeedNone,
  prune: () => Effect.succeed(0),
});

/** Stores step outputs in memory, every one of them from a succeeded Attempt. */
export const succeededStepOutputs = memoryStepOutputLayer(() => Effect.succeed(true));
