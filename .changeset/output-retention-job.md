---
"@usine/orchestrator": minor
---

`OutputRetention` deletes, at startup and every hour, the step output bodies of items that closed or merged more than `settings.output_retention_days` ago, and deletes nothing without the setting. `TaskOutputView.prunedAt` and `SettingsView.outputRetentionDays` report the deletion time and the setting. `OperatorObservation.runOutput` fails with `StepOutputPrunedError`, which the operator API answers with `410`.
