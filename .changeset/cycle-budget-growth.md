---
"@usine/core": minor
"@usine/api": minor
"@usine/engine": minor
"@usine/plugin": minor
"@usine/github": minor
"@usine/plugin-github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A **Cycle budget exhausted** entry for a pull request shows, in the web UI and the desktop app, its added and removed lines at the first run of the cycle and now, how many times the added lines grew if they grew by more than half, and a link to the latest review. `CycleBudgetNeed` has these facts in `growth` and `latestReviewUrl`, and a source plugin can report them with the optional handler `pullRequest`.
