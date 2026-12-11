---
"@usine/orchestrator": minor
"@usine/plugin": patch
"@usine/server": patch
---

The CI reconcile runs in its own fiber of the core, independent of the GitHub plugin: every `settings.poll_interval` seconds for every repository, and at once for a repository that a source's signal or a refresh names. CI waits complete while the GitHub plugin is failed or restarting. A repository whose CI reads fail three times in a row shows **CI of <repository> not read** in Needs attention, reported by `usine` under the key `ci:<repository>`; GitHub poll failures no longer count CI reads. `TriggerIntake.resets` returns a cycle-budget reset once a CI reconcile has admitted the CI fixes it replayed, so polling acknowledges a reset only after that. `SourceStatus.refreshed` takes the refreshed repository, and `SourceStatus.hints` subscribes to the repositories that signals and refreshes name. A reconcile that dies is logged and shown as **CI reconcile failed** under `usine` with the key `ci` until a reconcile of every repository completes, and the fiber keeps running; `Orchestrator.run` dies when the supervisor or the CI fiber dies instead of running on without it.
