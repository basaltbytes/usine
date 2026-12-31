---
"@usine/api": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

A failure of the run that opened an issue marks only the task of the run's own item as needing attention, not the issue that it opened. The card of that issue no longer shows the failure or offers actions on the run.
