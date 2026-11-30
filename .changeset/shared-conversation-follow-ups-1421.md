---
"@usine/agents": patch
---

A Codex child that the operator interrupts now pauses even when Codex refuses a late interrupt of the turn before, instead of failing with "Codex child session was interrupted". `RunningSession.steer` on a Codex or Pi child sends its message as the session's own input, so the harness's record of that steer never marks an operator message with the same text as read. An operator message sent while a child waits for its background work is sent as input to an idle session.
