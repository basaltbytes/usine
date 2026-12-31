import { type CoreMessageData, type CoreOperationName, renderCore } from "@usine/api/messages";
import type { RunView } from "@usine/api/run";
import type { Can } from "@usine/core/can";
import { OperationAction } from "@usine/core/display";
import { plainText } from "@usine/core/message";
import { OperationName } from "@usine/core/plugin";
import { Option, Schema } from "effect";

type FailedRun = Pick<
  RunView,
  "id" | "state" | "attempts" | "can" | "failureUnresolved" | "pickableOutcomes"
>;

const decodeFailedLabel = Schema.decodeUnknownOption(
  Schema.Struct({ unfinishedCi: Schema.Boolean }),
);

/** Whether the Run's unresolved failure ended a CI wait whose CI didn't finish. */
const endedUnfinishedCi = ({ state, failureUnresolved }: FailedRun): boolean =>
  failureUnresolved &&
  state._tag === "Failed" &&
  Option.exists(decodeFailedLabel(state.label.data), ({ unfinishedCi }) => unfinishedCi);

const operation = <Name extends CoreOperationName>(
  name: Name,
  label: CoreMessageData<Name>,
  parameters: Schema.JsonObject,
  can: Can,
): OperationAction =>
  OperationAction.make({
    label: plainText(renderCore(name, label).message),
    operation: OperationName.make(name),
    parameters,
    repository: Option.none(),
    confirm: false,
    can,
  });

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
      ? [operation("usine.apply_ci_labels", {}, { runId, attemptId }, can.applyCiLabels)]
      : []),
    ...pickableOutcomes.map((outcome) =>
      operation("usine.pick_outcome", { outcome }, { runId, attemptId, outcome }, can.pickOutcome),
    ),
  ];
};
