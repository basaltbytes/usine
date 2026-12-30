---
"@usine/engine": patch
"@usine/server": patch
---

After a provider capacity refusal, the first waiting run that gets a worker slot tests the provider. A run limited to a busy or paused worker no longer keeps the other runs waiting.
