---
"@usine/agents": patch
---

Closing a child session on a remote worker no longer waits forever when the worker accepts the stop command or the remove command but doesn't answer. usine gives up on a command after 30 seconds and logs a warning.
