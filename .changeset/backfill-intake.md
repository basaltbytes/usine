---
"@usine/orchestrator": minor
---

The trigger intake skips an item for a loop whose `backfill` is false when the item last changed before the loop became subscribed, and still stores the item's projection. `TriggerIntakes.reconcile(plugin, streams, loaded)` records each loop on the source's streams in `LoopSubscriptions` and returns the intake's subscriptions, each subscribed loop with its `key`, `backfill` and `since`, which `make` takes; the intake layer requires `LoopSubscriptions`. A GitHub loop that sets `backfill` re-reads its repositories when the value changes.
