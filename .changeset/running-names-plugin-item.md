---
"@usine/api": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

The lists of running work in the web and desktop apps name a run on a plugin's item, such as a Sentry issue, by the item instead of the loop. For API clients, `RunningAttemptView` and `RunFailureNeed` have this item in the new field `source`.
