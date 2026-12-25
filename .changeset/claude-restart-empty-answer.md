---
"@usine/core": minor
"@usine/agents": patch
"@usine/executor": patch
"@usine/engine": patch
"@usine/server": patch
---

An attempt no longer ends as a success with nothing pushed when Claude Code restarts while a background command runs. The restarted process first reports that command with an empty result without a model turn; the session skips it and answers the message that continues the work. Any other empty result of Claude Code fails the session with "The agent session ended without an answer". When a loop requires CI and a session ends as a success without its branch on origin, the attempt fails with "The agent session ended without pushing its branch.", its checkout is salvaged, and usine retries it once from the salvage. The message names the processes that the kernel killed for memory in the attempt's container, with the memory limit. `@usine/core/attempt/failure` has `InfraFailure.branchUnpushed` and `isBranchUnpushed`, `@usine/core/attempt` has `describeOutOfMemoryKills`, and `@usine/core/ci` has `startingHead` and `unpushedBranchFailure`.
