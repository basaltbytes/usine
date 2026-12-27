---
"@usine/core": minor
"@usine/plugin": minor
"@usine/github": minor
"@usine/plugin-github": patch
"@usine/engine": minor
"@usine/api": minor
"@usine/agents": patch
"@usine/orchestrator": minor
"@usine/server": minor
---

The run page and the run drawer have one short header: the issue's number and title, then the state with its time, what asks for the approval or why the run failed, the worker, the loop, and the model with the harness's icon. The rest is in a card on the state and in the **More actions** menu, where **Cancel run** asks once more in place. The sidebar of the web app has a **Running** group with what waits for you and the runs in progress, each with a card that shows the tool call in progress. Codex has the OpenAI mark. For API clients, `approvalReason` of a run and of `ApprovalNeed` is replaced by `approvalDecision`, an `ApprovalDecision` of `@usine/core/run/approval` with the condition, what decided it, and who set each label; runs opened before the upgrade have `null`. `RunningAttemptView` has `currentCall`, and `ApprovalNeed`, `RunFailureNeed`, `BackgroundWaitNeed`, and `CycleBudgetNeed` have `brain`, `worker`, and `startedAt`, with `outOfMemory` on a failure. A plugin's `approval` handler returns `labels` and `askLabel` in place of `notes`, and `required` with a `basis`.
