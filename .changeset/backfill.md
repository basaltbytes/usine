---
"@usine/server": minor
---

A loop's `backfill` says whether it handles the items that last changed before it became subscribed: when it was created, its trigger changed, or it was resumed. With `backfill: false`, the loop skips those items until they change again. Each stream declares the default; `github.issue` and `github.pr` default to `true`, so GitHub loops behave as before, and setting or changing `backfill` on a GitHub loop makes usine read its repositories again.
