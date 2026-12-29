---
"@usine/agents": patch
---

Stopping a child session on a remote worker no longer waits forever when the worker accepts the command but doesn't answer. usine gives up after 30 seconds and logs a warning.
