---
"@usine/agents": patch
---

A remote child whose new harness process is lost during a recovery, such as while it sends the continuation instruction, now recovers again instead of failing the session, unless the reopen itself fails. Claude Code, Codex, and OpenCode share this behavior, and the limit of three continuation turns within ten minutes bounds it.
