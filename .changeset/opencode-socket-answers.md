---
"@usine/agents": patch
---

The OpenCode bridge numbers each client MCP socket and puts the number in `socket` on every message and close line. It drops an answer to a request of an earlier socket, with a warning, so the model no longer gets the result of an older tool call as the answer to a new one after OpenCode reconnects.
