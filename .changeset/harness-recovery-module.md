---
"@usine/agents": patch
---

Claude Code, Codex, and OpenCode children recover a lost remote harness process through one shared procedure. An OpenCode child now ends the wait for its background work before it reopens the saved session, as Claude Code does, so a wait limit or grace period of the lost bridge's answer can't pass during the reopen and return that answer. A Claude Code child now marks its queued operator messages unsent after the new process starts instead of before, so a resume that fails leaves them as they were before the session fails.
