---
"@usine/engine": minor
"@usine/orchestrator": patch
"@usine/server": patch
---

A repeated reset of an answered cycle budget ask now checks `operate` on the project of the ask's repository, so a project operator gets the empty list that an instance admin gets instead of an access error. `CycleBudgets.askRepository` in `@usine/engine/cycle-budget` returns the repository of an open or answered ask.
