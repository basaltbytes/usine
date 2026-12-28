---
"@usine/server": patch
---

After the upgrade helper is killed, the recovery that starts the server again waits up to 30 seconds for the remaining processes of the helper to exit. Before, it did nothing if one of them still held the helper's lock, and the server stayed stopped.
