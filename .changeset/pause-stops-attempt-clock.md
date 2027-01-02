---
"@usine/server": patch
---

The time that an agent is paused no longer counts toward `settings.max_attempt_minutes`, so a paused run doesn't fail with **Time limit reached**.
