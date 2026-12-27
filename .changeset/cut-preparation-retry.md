---
"@usine/core": minor
"@usine/engine": patch
"@usine/api": minor
"@usine/server": patch
---

A restart during an attempt's preparation no longer uses up one of the run's three automatic attempts. An attempt that a restart ends before its agent starts, for example while it waits for a machine, stays in the run's history, and the run starts again however many such restarts there were. The new attempt doesn't repeat the label changes and webhooks of the `start` moment that already applied. Attempts whose agent had started, and preparations that fail by themselves, still count. The new optional key `cutBeforeAgentStarted` of `InfraFailure` marks the ended attempt, and `isCutBeforeAgentStarted` of `@usine/core/attempt/failure` reads it.
