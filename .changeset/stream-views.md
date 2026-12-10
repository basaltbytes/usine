---
"@usine/api": minor
"@usine/orchestrator": minor
---

`StreamView` (`@usine/api/configuration`) and `streamView` (`@usine/orchestrator/operator`) describe a stream to a client: its descriptor's name, label, setting fields with their defaults, subject, condition rule, labels, pull request and `backfill` flags, the keys a loop on it may set, and the CEL environment of a loop's expressions on it. `configurationCapabilities` returns one per registered stream in `streams`. `LoopFileView` and `LoopSummaryView` replace `cron` and `timeZone` with `settings`, the trigger's settings as its stream encodes them, and add `backfill`, which is null when the loop takes its stream's default.
