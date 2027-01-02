---
"@usine/engine": patch
---

After a restart, a run whose attempt already finished records the stored result without waiting for a worker slot. A run limited to a paused or busy worker no longer stays **Running**.
