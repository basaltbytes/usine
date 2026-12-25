---
"@usine/orchestrator": minor
---

The orchestrator publishes a `configuration` change notice each time that the supervisor becomes ready or its reason changes. A message that arrives after a failed startup check starts a new check before the orchestrator refuses it.
