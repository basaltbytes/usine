---
"@usine/agents": patch
---

A remote child whose new harness process is lost during a recovery, such as while it sends the continuation instruction, now recovers again instead of failing the session, unless the reopen itself fails. Claude Code, Codex, and OpenCode share this behavior. When the new process is lost three times in a row during one recovery, whatever step loses it, the session fails with that loss.
