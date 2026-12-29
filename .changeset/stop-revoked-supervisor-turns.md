---
"@usine/orchestrator": patch
"@usine/server": patch
---

A running supervisor turn stops when the token that posted its message is revoked or expires, or when its member is removed. The server checks at each usine tool call, every 30 seconds, and before it accepts the answer. The turn fails with the reason, such as "The token that posted this message was revoked or expired.", instead of storing an answer. Reduced permissions still refuse only the calls that need them. `MemberTurns.run` in `@usine/orchestrator/conversation/access` can fail with `TurnAccessError`.
