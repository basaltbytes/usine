---
"@usine/agents": minor
"@usine/durable": patch
---

A Claude Code session returns the answer of the last turn that its input started, and no earlier one. A session that reattaches to a running process after a server restart waits for the turn of a message that Claude Code hasn't read, instead of returning the answer of the turn before it, unless Claude Code reports no session state: such a version's first result covers the message if it doesn't name the messages that it read. A turn that reads a message during a tool call and then goes idle without a result fails the session with "The agent session ended without an answer" instead of waiting forever, unless another message can still start a turn. If Claude Code cancels a queued message, or completes it without a model turn, a held session reports its last answer idle again, a session that was idle in a pause until the message resumed it is paused again and returns nothing until another message, and a session whose last result counted that message returns that result. `RunningSession.steer` is removed: call `RunningSession.intervene(Steer.make({ message }), onDelivery)`. The stub in `@usine/durable/testing` no longer has it.
