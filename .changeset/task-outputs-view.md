---
"@usine/orchestrator": minor
---

A task read at the `results` depth lists the step outputs of the task's runs in `outputs`, without their content, each with its run, pull request, and whether its commit is behind the pull request head. `OperatorObservation.runOutput` reads a run's output with its stored gzip body, and fails with `StepOutputNotFoundError` for a run the caller can't read.
