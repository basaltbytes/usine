---
"@usine/orchestrator": minor
"@usine/github": minor
---

The notices of needs and of GitHub access problems render their titles and sentences from the core's catalog in `@usine/api/messages`, and their `data` is the data of the code's entry. An access problem's notice no longer dates the installation request or the suspension; its data no longer holds the problem's JSON, which the entry's `problem` keeps. `@usine/github/diagnosis` no longer has `accessProblemCopy` and `accessProblemText`; `@usine/orchestrator/operator` exports `accessProblemText` with `accessProblemNotice`. The plugin registry reads `coreNamespaces` from `@usine/api/messages`.
