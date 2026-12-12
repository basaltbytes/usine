---
"@usine/github": minor
"@usine/orchestrator": patch
---

`GitHubPolling.checkOpenIssues` and the GitHub host service report closed and missing issues separately in one batched check. `missingIssues` continues to return only missing issue numbers.
