import { Option, Schema } from "effect";
import { EffectFailureView, LabelChangeFailureView } from "@usine/api/needs";
import { GITHUB_LABELS } from "@usine/core/effect";
import { LoopLabelChange } from "@usine/core/loop";
import type { Application } from "@usine/engine/effects";
import { EffectFailureFact } from "../needs/fact.ts";

export const effectFailureNeed = (row: Extract<Application, { state: "failed" }>) => {
  const {
    applicationId,
    runId,
    loopName: loop,
    repository,
    effect,
    moment,
    outcome,
    failure: message,
  } = row;
  const change =
    effect === GITHUB_LABELS
      ? Schema.decodeUnknownOption(LoopLabelChange)(row.argsJson)
      : Option.none();
  const fact = {
    id: "effect:" + row.applicationKey,
    applicationId,
    runId,
    loop,
    repository,
    retryable: row.origin !== "agent",
    failure: EffectFailureView.make({ effect, moment, outcome, message }),
  };
  return EffectFailureFact.make(
    Option.isSome(change)
      ? {
          ...fact,
          labelChangeFailure: LabelChangeFailureView.make({
            moment,
            message,
            added: change.value.add,
            removed: change.value.remove,
          }),
        }
      : fact,
  );
};
