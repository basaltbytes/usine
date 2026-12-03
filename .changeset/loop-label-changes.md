---
"@usine/core": minor
"@usine/config": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A loop can declare `labels` with the label changes that usine applies to the run's item: `on_start` when an attempt starts, before the agent runs, and `on_question` and `on_blocked` when an attempt ends with a question or a blocker. Each change has `add` and `remove` lists. usine applies `on_start` only once the attempt has started, so a run that waits for approval or a worker keeps its trigger label; if GitHub refuses it, the attempt fails with a retryable `InfraFailure` and the agent doesn't start. A refused change on a question or blocker keeps the outcome, and Needs attention names it. A schedule loop can't set `labels`, and an undeclared label logs a warning. The task of such a loop tells the agent that usine moves the item's labels. The loop page lists the changes, and the run page shows them apart from the agent's own changes. `@usine/core/loop` exports `LoopLabelChange` and `LoopLabelMoment`; `@usine/config/loop` exports `LoopLabels`, `labelChangeAt`, and `declaredLabelNames`; `@usine/engine/loop-labels` exports the `LoopLabelWriter` port that engine hosts provide and the `LoopLabelRecords` store; the operator API adds `LoopLabelsView`, `LoopLabelsChangedView`, and `LabelChangeFailureView`.
