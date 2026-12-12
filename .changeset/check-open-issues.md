---
"@usine/github": minor
"@usine/orchestrator": patch
"@usine/plugin": minor
"@usine/engine": minor
---

`ItemProjectionReader.unsettled` and `TriggerIntake.unsettled` return item keys and stored payloads together. `GitHubPolling.checkOpenIssues` compares the stored update times with GitHub and reports changed and missing issues separately in one batched check.
