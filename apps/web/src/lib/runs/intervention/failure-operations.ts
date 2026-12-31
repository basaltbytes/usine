import { catalog } from "@usine/api/messages";
import type { RunView } from "@usine/api/run";
import type { OperationAction } from "@usine/core/display";
import { Option, Schema } from "effect";
import { coreOperationAction } from "~/lib/display/action";

type FailedRun = Pick<
  RunView,
  "id" | "state" | "attempts" | "can" | "failureUnresolved" | "pickableOutcomes"
>;

const decodeFailedLabel = Schema.decodeUnknownOption(catalog["run.state.failed"].data);

/** Whether the Run's unresolved failure ended a CI wait whose CI didn't finish. */
const endedUnfinishedCi = ({ state, failureUnresolved }: FailedRun): boolean =>
  failureUnresolved &&
  state._tag === "Failed" &&
  Option.exists(decodeFailedLabel(state.label.data), ({ unfinishedCi }) => unfinishedCi);

/**
 * Returns the buttons that keep the work of a failed Run, as its Needs attention entry has them:
 * Apply CI labels for a CI wait that didn't finish, and one Pick per outcome for a report without
 * one that usine could apply. Each has the Run's `can` entry, so a member who may not act reads the
 * reason; a Run whose state calls for neither has no buttons.
 */
export const failureOperations = (run: FailedRun): ReadonlyArray<OperationAction> => {
  const attemptId = run.attempts.at(-1)?.id;
  if (attemptId === undefined) return [];
  const { id: runId, can, pickableOutcomes = [] } = run;
  return [
    ...(can.applyCiLabels.allowed || endedUnfinishedCi(run)
      ? [
          coreOperationAction("usine.apply_ci_labels", {
            label: {},
            parameters: { runId, attemptId },
            can: can.applyCiLabels,
            confirm: false,
          }),
        ]
      : []),
    ...pickableOutcomes.map((outcome) =>
      coreOperationAction("usine.pick_outcome", {
        label: { outcome },
        parameters: { runId, attemptId, outcome },
        can: can.pickOutcome,
        confirm: false,
      }),
    ),
  ];
};
