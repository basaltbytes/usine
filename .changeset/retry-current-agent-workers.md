---
"@usine/orchestrator": patch
"@usine/server": patch
---

**Retry with current agent** refuses a run that was edited to another agent when that agent, or the agent that the run opened with, sets `workers`, as **Edit and retry** does.
