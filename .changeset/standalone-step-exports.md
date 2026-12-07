---
"@usine/durable": minor
"@usine/executor": minor
"@usine/orchestrator": minor
---

A script can now run one loop step without the server, the engine, or a runtime database. `@usine/durable/live` exports `memoryLayer`, the attempt runtime with real child sessions and an attempt journal in memory. `@usine/executor/host-login-lock` exports the lock that harness logins need. `@usine/orchestrator/loop-trigger` exports `evaluateTrigger`, `evaluateTriggerOnEach`, and `withGeneratedInstructions`.
