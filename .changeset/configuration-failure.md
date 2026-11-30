---
"@usine/core": minor
"@usine/durable": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A run whose agent's harness doesn't offer its model or reasoning effort fails after one attempt with `ConfigurationFailure`, which names the agent, the harness, and the model. The coordinator reads `UnknownModelError` and `UnsupportedEffortError` from a child as `ChildMisconfigured` instead of an infrastructure failure, so the engine no longer retries it. While the loop's newest run on an item has an unresolved configuration failure of the same agent definition, the loop opens no new run for the item, including for an event that the item queued during that run; a sighting with a changed agent opens one with the current agent. `POST /api/runs/:runId/retry-with-current-agent` and **Retry with current agent** on the run page retry a failed run with its task and the loaded definition of its agent, and **Needs attention** names the agent to edit.
