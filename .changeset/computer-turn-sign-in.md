---
"@usine/core": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

A turn on a computer records its sign-in in `ranOn` once the computer has opened the turn's seat, instead of when the turn starts. After a lost connection, `usine computer` opens the seat only after it has checked Claude Code and Codex again and reported what changed, so the turn and its usage name the sign-in that the turn runs with, also when the instance can't store that report. While a computer is connected, the instance shows its last report. The new `signInTurn` in `@usine/core/conversation` records it.
