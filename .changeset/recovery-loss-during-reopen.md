---
"@usine/agents": patch
---

A remote child whose new harness process is lost during a recovery, such as while it sends the continuation instruction, now recovers again instead of failing the session, unless the reopen itself fails. Claude Code, Codex, and OpenCode share this behavior, and a new limit of three reopens within ten minutes bounds it, whatever step loses the new process, as well as the reopens of a child that waits for guidance.
