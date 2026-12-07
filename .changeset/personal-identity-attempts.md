---
"@usine/core": minor
"@usine/executor": minor
"@usine/github": minor
"@usine/orchestrator": minor
---

Attempts can run with a personal GitHub identity, as the operator's own account. In `@usine/core`, `WriterAccount`, `WriterAccountId`, and `WriterLogin` (a bot login or a user's login) replace `BotAccount` and `BotUserId`, a RunSpec's `botLogin` accepts a user's login, and `hasAgentSignature` tells whether a comment ends with an agent's signature. In `@usine/executor`, `CredentialProvider.issue` takes the attempt's worker (`CredentialWorker`), and `WorkerCredential.username` sets the user name that git and gh in the attempt use (`x-access-token` by default). In `@usine/github`, `GitHubIdentity` has a `kind`, `PersonalWriter.account` is a `WriterAccount`, and `GitHubItemHistory.writerChanges` replaces `appChanges`: for a user's login, it counts only the comments and reviews that end with an agent's signature. In `@usine/orchestrator`, `gitHubCredentialLayer` gives a personal identity's token only to attempts on local workers; with a personal identity, approval conditions that read `labelEvents` always require approval, a run's GitHub changes leave out the operator's own label changes and unsigned comments, and `RunDetailView.personalToken` names the token's account and the run's access. `PollingTriggers`, `ScheduleTriggers`, `CiMonitor`, `triggerConditionLayer`, and `engineItemChecksLayer` require `GitHubIdentity`.
