---
"@usine/agents": patch
---

An OpenCode child whose saved session holds no input when it reopens, after a lost bridge or an orchestrator restart, now receives its original task instead of the continuation instruction. Before, such a session got the continuation instruction without ever having been told what to do. usine reads the session's user messages and its inbox; a task that OpenCode queued but hasn't delivered counts as saved, so the session isn't sent the task twice.
