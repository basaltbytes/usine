---
"@usine/api": minor
"@usine/server": patch
---

Every GET endpoint of the contract declares which change notices make its answer stale. `@usine/api/changes` exports the `StaleOn` annotation, the `staleness` table keyed by operation ID, and `isStale` and `isStaleAfter`, which apply it to a change or a notice. The OpenAPI document publishes each entry as `x-usine-stale-on`, and the web UI refreshes its reads from this table.
