---
"@usine/agents": minor
"@usine/durable": patch
---

A Claude Code session returns the answer of the last turn that its input started, and no earlier one. A session that reattaches to a running process after a server restart waits for the turn of a message that Claude Code hasn't read, instead of returning the answer of the turn before it, and marks the message as read only in its own turn. A turn that reads a message during a tool call and then goes idle without a result fails the session with "The agent session ended without an answer" instead of waiting forever. If Claude Code cancels a queued message, or completes it without a model turn, a held or paused session reports its last answer idle again, and a session whose last result counted that message returns that result. `RunningSession.steer` is removed: use `RunningSession.intervene` with a `Steer`. The stub in `@usine/durable/testing` no longer has it.
