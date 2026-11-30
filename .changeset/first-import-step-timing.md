---
"@usine/orchestrator": minor
"@usine/server": patch
---

When `usine up`, or a `usine config` command other than an `import` into an empty store, opens the configuration store, it logs `Configuration step finished` for the `read` step, and for the `parse` and `store` steps of an import into an empty store, with each step's `durationMillis` and `outcome`, as configuration saves do. A slow first start now shows which step took the time. `@usine/orchestrator/current-instance` exports `timedStep`, which runs an effect as such a step.
