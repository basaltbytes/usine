---
"@usine/executor": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

usine prepares the supervisor sandbox image only when you set `settings.supervisor`. Instances without a supervisor skip image pulls and the associated warnings. You can configure a supervisor while usine is running. Clearing the setting cancels an active pull and stops retries.
