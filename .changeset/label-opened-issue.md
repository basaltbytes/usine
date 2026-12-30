---
"@usine/api": patch
"@usine/core": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/plugin": minor
"@usine/plugin-github": minor
"@usine/plugin-sentry": patch
"@usine/server": minor
---

A loop on any stream can label the GitHub issues that its run opened: set `target: opened_issue` in a `github.labels` effect at an outcome. If the run ends with that outcome and reported no issue, it fails and **Needs attention** shows why.
