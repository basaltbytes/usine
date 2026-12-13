import { Effect, Layer, Option } from "effect";
import { CiMonitor } from "../../src/ci/ci.ts";

/** Existing polling scenarios have no CI handoffs. */
export const idleCiMonitor = Layer.succeed(CiMonitor)({
  reconcile: () =>
    Effect.succeed({
      outcomes: [],
      failures: [],
      nextPollAt: Option.none(),
    }),
  rerunWorkflow: () => Effect.die("unused workflow rerun"),
  applyLabelsAfterGreen: () => Effect.die("unused CI labels"),
});
