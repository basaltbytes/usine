---
"@usine/core": minor
"@usine/engine": patch
"@usine/github": minor
"@usine/orchestrator": patch
"@usine/server": patch
---

A CI attempt whose jobs GitHub canceled, such as one that a watchdog canceled or whose job reached its time limit, is no longer recorded as a CI failure. The run starts no fix, spends no cycle, and waits for a rerun until the CI timeout. When the rerun passes, usine applies the completion labels. Without a rerun, the run needs attention, but statistics don't count it as an agent failure. A failed job counts as a gate job, which starts no fix, only if the workflow file lists a canceled or unfinished job in its `needs`. `WorkflowJob` in `@usine/github/checks` has `canceled` and `needs`, and its `failed` excludes canceled jobs. `CiIncomplete` has `canceled`, and `InfraFailure` has `ciCanceled`.
