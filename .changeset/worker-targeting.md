---
"@usine/core": minor
"@usine/config": minor
"@usine/api": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

Agents and loops accept an optional `workers` list to target specific configured workers, intersecting both lists when both are set. Admission, preflight, model warnings, and scheduling are scoped to each worker's eligible roster, and configuration validation rejects unknown workers, empty intersections, and deleting a referenced worker. Runs of a deleted or renamed loop keep the `workers` that the loop had when they opened.
