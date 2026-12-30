---
"@usine/config": minor
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": patch
---

**Run again** and **Edit and run again** refuse an agent whose `workers` have no worker in common with the loop's, with a message that names both lists. Before, the new run opened and never got a worker.
