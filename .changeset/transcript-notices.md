---
"@usine/core": patch
"@usine/engine": patch
"@usine/server": patch
---

Transcript entries refresh the open run, desk, and statistics without reloading boards, tasks, attention, and navigation on every entry. Needs attention still refreshes when a worker stops responding or recovers, a background wait changes, or a pool reports its limits. Applied interventions still refresh those views immediately. Increases in token usage refresh them at most once every 30 seconds per attempt.
