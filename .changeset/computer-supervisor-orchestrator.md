---
"@usine/orchestrator": minor
---

A conversation can run its turns on the posting member's computer. The orchestrator resolves the place of each turn to a supervisor placement, keeps a turn waiting while its computer isn't connected or runs as many turns as it can, runs the computer's tool calls with the turn's own access, and fails the turn when the computer disconnects or needs more than 10 minutes to open it. A turn runs on a computer only when the credential that posted it has all of its member's access. When a harness no longer has the conversation's session, the turn starts a new one with the earlier messages, also on the instance. A turn that reports the answers to permission requests runs where the turn that made them ran. `@usine/orchestrator/computers` keeps the members' computers, at most 20 each, and their links.
