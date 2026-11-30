---
"@usine/agents": patch
---

Operator input that arrives while a remote child recovers from a lost harness process now waits until the recovery ends, and then applies in the order it arrived. Before, a message that the new process accepted before the recovery reset the child's inbox was sent a second time. Claude Code, Codex, and OpenCode share this behavior.
