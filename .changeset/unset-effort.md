---
"@usine/core": minor
"@usine/agents": minor
"@usine/config": minor
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

`options.effort` is optional in an agent, its `decision`, and `settings.supervisor`: without it, the harness uses its own default effort, which the apps show as **Default**. **Breaking**: the brains in the views of the operator API have `options`, a list of `{ id, label, value, valueLabel }`, in place of `effort`, which is now the option with the ID `effort`.
