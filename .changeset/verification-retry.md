---
"@usine/core": minor
"@usine/engine": patch
"@usine/server": patch
---

A slow or failed verification of a finished attempt's pull request no longer runs the agent again. Each try of the `git` and GitHub reads has 30 seconds instead of 10, and the reads that fail or time out repeat, up to three tries with backoff. If they still fail, the run fails in **Needs attention** and waits for the operator. `InfraFailure.agentFinished` marks this failure, and `isAutoRetryableFailure` refuses it. Each read logs its command, duration, and outcome.
