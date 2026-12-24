---
"@usine/core": minor
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

When a turn of a supervisor conversation can't reopen the saved harness session, the new session's prompt starts with the earlier messages: each member message with its author and the names of its attachments, and each answer, up to 100,000 characters. The supervisor is told how many older messages were left out. The web UI and the desktop app show a line above that turn: **The supervisor started a new session. Earlier messages were sent again, without tool results.** The line says so when the messages were too long to send, or when the turn ended before the harness confirmed the new session. In the API, each turn of a conversation has `notice`, which is null or a catalog message such as `conversation.session_restarted`. In `@usine/core`, a turn that started can have `restarted` (`starting`, `replayed`, or `omitted`), which `restartTurn` sets.
