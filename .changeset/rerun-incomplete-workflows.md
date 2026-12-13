---
"@usine/api": minor
"@usine/core": minor
"@usine/engine": minor
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

Project operators can rerun GitHub Actions workflows from **Needs attention**, `usine rerun-workflow`, or a supervisor permission request. The new `operator.rerunWorkflow` endpoint supports all jobs or failed jobs and their dependents. The GitHub App needs the optional `actions: write` permission. After incomplete CI passes on the same head, usine applies the recorded completion labels and resolves the failure.
