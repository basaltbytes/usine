---
"@usine/executor": patch
"@usine/server": patch
---

The supervisor sandbox starts when its model relay's bridge connects just before the relay listens. The bridge tries again when the relay's socket refuses its connection, for up to 10 seconds, instead of exiting with code 2, which made the sandbox unavailable. usine logs the first refusal.
