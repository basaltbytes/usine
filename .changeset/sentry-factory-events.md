---
"@usine/server": minor
"@usine/plugin-sentry": minor
"@usine/core": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/config": minor
"@usine/plugin": minor
"@usine/api": minor
---

Install `@usine/plugin-sentry` to trigger triage on new errors, regressions, and escalations. Agents can inspect events, archive noise, and resolve issues with server-side tools. Loops can react to closed runs and new needs through `usine.run` and `usine.need`. Plugins can subscribe to run closures and need changes across the instance. Sources can read a previously stored item with `intake.previous` and return `CurrentItem.Superseded()` to skip a queued event without removing its item.
