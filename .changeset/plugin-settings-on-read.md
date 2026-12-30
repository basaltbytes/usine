---
"@usine/config": patch
"@usine/server": patch
---

A stored loop is no longer quarantined when an effect's plugin accepts only its own settings and its entry also has `package` or `secrets`.
