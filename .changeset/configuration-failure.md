---
"@usine/agents": minor
"@usine/core": minor
"@usine/durable": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A run whose agent's harness doesn't offer its model or reasoning effort fails after one attempt with `ConfigurationFailure`, which names the agent, the harness, and the model. The coordinator reads `UnknownModelError` and `UnsupportedEffortError` from a child as `ChildMisconfigured` instead of an infrastructure failure, so the engine no longer retries it, and a capacity group that the attempt tested stays at capacity for the next waiting run. OpenCode reports a missing gateway slot, an unreachable provider, or a model that it turned off as `PoolUnavailableError`, which stays an infrastructure failure. While the loop's newest run on an item has an unresolved configuration failure of the same agent definition, the loop opens no new run for the item, including for an event that the item queued during that run, and the board shows the item as `ConfigurationHeld` with that run; its card names the agent to edit and offers **Retry**. A sighting with a changed agent opens a run with the current agent, and a queued trigger match takes the loaded definition of its loop's agent at its recheck, also when GitHub can't be read. `POST /api/runs/:runId/retry-with-current-agent` and **Retry with current agent** retry a failed run with its task and the loaded definition of its agent. The run page offers it whenever the agent changed, and the board card offers it instead of **Retry** when the agent changed after a configuration failure, which the desk reports as `agentChangedSinceConfigurationFailure` on `RunFailed`. **Needs attention** names the agent and says that the fix is the agent or the harness on the worker.
