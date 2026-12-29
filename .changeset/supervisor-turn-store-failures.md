---
"@usine/executor": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

A supervisor turn whose conversation couldn't be saved after the answer now keeps the whole answer readable, says that the answer is complete, and leaves the conversation as the last saved turn left it, also on Pi. usine also tries again to store the end of a turn when the database fails for a moment, runs a turn whose end it couldn't store again before the messages after it, and stops a turn at once when its events can't be stored.
