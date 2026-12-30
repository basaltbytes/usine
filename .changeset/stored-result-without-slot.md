---
"@usine/engine": patch
"@usine/server": patch
---

After a restart, usine records the result of an attempt that already finished even if no worker is free for its run.
