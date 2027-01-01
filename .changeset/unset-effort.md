---
"@usine/core": minor
"@usine/agents": minor
"@usine/config": minor
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

`options.effort` is optional in an agent, its `decision`, and `settings.supervisor`. Without it, usine sends no effort and the harness uses its own default. A new agent or supervisor has none, and the apps show this choice as **Default**, or as **Default (Low)** where the model catalog marks an effort. Stored efforts stay as they are.

**Breaking**: the views of the operator API no longer have `effort`, such as in a run's `agentBrain`, an attempt's `brain`, a transcript session, and a configured agent. Read `options` instead: a list of `{ id, label, value, valueLabel }` with the options that the brain sets, in which the effort has the ID `effort`.
