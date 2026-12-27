---
"@usine/engine": patch
"@usine/server": patch
---

A restart no longer delivers an outcome, question, or blocker effect a second time when the stop cut its delivery and the effect isn't idempotent, such as a plugin's comment. The operator checks whether it applied, and picks the outcome again to deliver it.
