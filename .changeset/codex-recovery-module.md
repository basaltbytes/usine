---
"@usine/agents": patch
---

A Codex child whose remote app-server is lost now ends the wait for its background work before it reopens the saved thread, as Claude Code does, so a wait limit or grace period of the lost process's answer can't pass during the reopen and return that answer. A reopen that fails no longer leaves that wait running before the session fails.
