---
"@usine/engine": patch
"@usine/server": patch
---

A restart no longer delivers an outcome, question, or blocker effect a second time when the stop cut its delivery and the effect isn't idempotent, such as a plugin's comment. The operator checks whether it applied. For an outcome, the attempt fails, and picking the outcome again delivers the effect. A question or blocker keeps its result, and its effect stays failed.
