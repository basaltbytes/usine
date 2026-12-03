---
"@usine/orchestrator": minor
---

Requires `effect` 4.1.7 instead of 4.0.6, and depends on `@effect/platform-node` and `@effect/platform-node-shared` 4.1.7 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). The conversation layers require `Digest` and `SecureRandom` from `effect/crypto` instead of `Crypto`.

A schedule whose cron time falls in a DST spring-forward gap now fires that day at the same local time moved forward by the length of the gap, for example at 03:30+02:00 for `30 2 * * *` and at 03:15+02:00 for `15 2 * * *` in Europe/Warsaw on 2026-03-29. It used to report a `ScheduleCronFailure` for that day and skip it. Across a DST fall-back, a schedule still fires at both instants of a repeated local time. `ScheduleCronFailure` now reports a cron expression that matches no date, such as `0 0 30 2 *`.
