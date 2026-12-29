---
"@usine/core": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

A supervisor turn whose conversation couldn't be saved after the answer now keeps the whole answer readable, and says that the answer is complete and that a later turn may not remember it. usine also tries again to store the end of a turn when the database fails for a moment, runs a turn whose end it couldn't store again before the messages after it, and stops a turn at once when its events can't be stored.
