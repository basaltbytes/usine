---
"@usine/agents": patch
---

An operator message or steer that arrives while a remote child recovers from a lost harness process is now answered at once as queued, and the recovery sends it to the new process once. Before, a message that the new process accepted before the recovery reset the child's inbox was sent a second time. An interrupt during a recovery pauses the child before the recovery sends any input, and a release applies at once. A recovery that fails sends no operator input. Claude Code, Codex, and OpenCode share this behavior.
