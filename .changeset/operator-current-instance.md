---
"@usine/orchestrator": minor
---

`Operator` and `OperatorObservation` from `@usine/orchestrator/operator` require `CurrentInstance` and read it once at the start of each call. Their members no longer take the loaded instance: `overview` and `desk` are effects, and `operator.detail(runId)` replaces `operator.detail(instance, runId)`. `OperatorObservation` adds `configuration`, the `OperatorConfiguration` view of the current instance, and `agents`, the names of its agents. `Operator.pause` and `Operator.unpause` accept a project-qualified loop name, or a short name while it is unique, and resolve it before the permission check. A missing or ambiguous name fails with `LoopNotFoundError`. `operatorObservationLayer` from `@usine/orchestrator/runtime` now requires `CurrentInstance`.
