---
"@usine/core": minor
"@usine/config": minor
"@usine/api": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

Agents and loops accept an optional `workers` list of configured workers, and a run uses only the workers that both its agent and its loop allow. **Edit and retry** refuses to change a run's agent when either agent sets `workers`.
