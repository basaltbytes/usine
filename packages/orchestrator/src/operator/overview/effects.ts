import { Array as Arr, Option, Schema } from "effect";
import { EffectFailureView, LabelChangeFailureView } from "@usine/api/needs";
import { GITHUB_LABELS } from "@usine/core/effect";
import { LoopLabelChange } from "@usine/core/loop";
import type { FailedApplication } from "@usine/engine/effects";
import { EffectFailureFact, type RunFailureFact } from "../needs/fact.ts";

const failureView = ({ effect, moment, outcome, failure }: FailedApplication) =>
  EffectFailureView.make({ effect, moment, outcome: Option.getOrNull(outcome), message: failure });

const labelFailure = (row: FailedApplication) =>
  row.moment !== "tool" && row.effect === GITHUB_LABELS
    ? Option.map(Schema.decodeUnknownOption(LoopLabelChange)(row.argsJson), ({ add, remove }) =>
        LabelChangeFailureView.make({
          moment: row.moment,
          message: row.failure,
          added: Option.isNone(row.reverts) ? add : remove,
          removed: Option.isNone(row.reverts) ? remove : add,
        }),
      )
    : Option.none<LabelChangeFailureView>();

/** Keeps the newest label refusal and omits absent keys from the attention revision. */
export const inlineFailures = (
  rows: ReadonlyArray<FailedApplication>,
): Pick<RunFailureFact, "labelChangeFailure" | "effectFailures"> => {
  let labelChangeFailure = Option.none<LabelChangeFailureView>();
  const effectFailures: Array<EffectFailureView> = [];
  for (const row of rows) {
    const label = labelFailure(row);
    if (Option.isSome(label)) labelChangeFailure = label;
    else effectFailures.push(failureView(row));
  }
  const labels = Option.isSome(labelChangeFailure)
    ? { labelChangeFailure: labelChangeFailure.value }
    : {};
  return Arr.isArrayNonEmpty(effectFailures) ? { ...labels, effectFailures } : labels;
};

export const effectFailureNeed = (row: FailedApplication) => {
  const change = labelFailure(row);
  const fact = {
    id: "effect:" + row.applicationKey,
    applicationId: row.applicationId,
    runId: row.runId,
    loop: row.loopName,
    repository: row.repository,
    state: row.state,
    retryable: row.state === "failed" && row.origin !== "agent",
    failure: failureView(row),
  };
  return EffectFailureFact.make(
    Option.isSome(change) ? { ...fact, labelChangeFailure: change.value } : fact,
  );
};
