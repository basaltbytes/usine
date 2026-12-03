---
"@usine/core": minor
"@usine/config": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/durable": minor
"@usine/executor": minor
"@usine/server": minor
---

Breaking: a loop declares its successful ends as named outcomes in `labels.outcomes`, which replaces `outcome_labels` with no compatibility period. Each outcome has a kebab-case name, a required `when` text, and optional `add` and `remove` lists. The agent starts its final report with `[usine:outcome <name>]`, and usine applies the outcome's label changes, records the outcome on the attempt, and the run succeeds. usine appends one line per outcome to the task and leaves it out of the recorded prompt; a loop with one outcome needs no marker. A report without a marker or with an undeclared name, or an outcome label change that GitHub refuses, fails the run with an `AgentFailure` in Needs attention, where the operator picks an outcome to close the run as succeeded, also through `POST /api/runs/{runId}/pick-outcome`. A loop with a `ci` policy can't declare outcomes. A loop file with `outcome_labels` fails validation with a message that names `labels.outcomes`, and a stored loop with it is quarantined while the other loops run; rewrite it with `labels.outcomes`. `@usine/core/loop` replaces `OutcomeLabels` with `OutcomeName`, `LoopOutcome`, `LoopOutcomes`, and `markedOutcome`; `StepResult` adds `outcome` and `RunState.Failed` adds `pickableOutcomes`. `@usine/engine` removes `@usine/engine/completion-check` and `Submission.outcomeLabels`, adds `LoopLabelWriter.outcomes`, `RunEngine.pickOutcome`, `Submission.outcomeInstructions`, and `OutcomeLabelsRefusedError`, and drops the `outcome_labels_json` column. `@usine/config` removes `UndeclaredOutcomeLabelWarning`, and `@usine/executor` and `@usine/durable` drop the outcome labels of `CheckoutRequest`, `RunSpec`, and the coordinator context. The operator API removes `outcomeLabels` and `undeclaredOutcomeLabels` from `LoopFileView` and adds `LoopLabelsView.outcomes`, `RunView.pickableOutcomes`, `RunFailureNeed.outcomePick`, and the `outcome` of each succeeded or failed attempt.
