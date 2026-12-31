---
"@usine/core": patch
"@usine/engine": patch
"@usine/server": patch
---

If usine can't prepare one of an outcome's inline changes, such as a label for an opened issue when the run reported none, it applies none of them. When GitHub refuses an outcome's labels after the run opened issues, the failure lists those issues so that you can check for duplicates before you retry.
