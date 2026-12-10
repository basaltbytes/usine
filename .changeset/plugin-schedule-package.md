---
"@usine/plugin-schedule": minor
"@usine/plugin": minor
"@usine/orchestrator": minor
"@usine/api": minor
---

The `schedule` plugin moves to its own package, `@usine/plugin-schedule`, which depends on `@usine/plugin` and `@usine/core` only and uses only the plugin contract. Its root entry exports the plugin as default, with its stream descriptor and settings schema. `SourceContext` in `@usine/plugin/source` gains `changed`, which completes when the configuration is loaded again, so that a source that waits between reads reads its subscriptions again at once. The orchestrator registers the plugin in its composition root, and the overview prunes dismissed entries once every running source has reported its failures. The `schedule.agent_missing` failure is gone, because a loop whose agent isn't in the roster is quarantined when the configuration loads. `@usine/api/needs` no longer exports `ScheduleAgentFailure`, `ScheduleCronFailure`, `ScheduleTickFailure`, or `ScheduleFailure`.
