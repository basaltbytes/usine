---
"@usine/core": minor
"@usine/engine": patch
"@usine/server": patch
---

A slow or failed verification of a finished attempt's pull request no longer runs the agent again. Each try of the verification has 30 seconds instead of 10. A verification that times out or whose `git` read fails repeats, up to three tries with backoff. Each GitHub read still makes up to three calls within a try. If a read fails all three and no other candidate branch or pull request verifies, the verification ends without another try. If the verification fails, the run fails in **Needs attention** with the reason of the last try, keeps the agent's report and commits, and waits for the operator. `InfraFailure.agentFinished` marks this failure, and `isAutoRetryableFailure` refuses it. Each read logs its command, duration, and outcome.
